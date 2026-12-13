import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { createAuthUseCases } from '@team-synergy/application';
import type { Db } from '@team-synergy/persistence';
import { Readable } from 'node:stream';
import { resolveAgentToolGrant, type RemoteMcpGrant } from './remote-mcp-authorization.js';
import { isSafeMethod, readWebCookies, trustedWebOrigin, verifyWebCsrf, webCookieSecure } from './web-session.js';
/** In-process only. An HTTP caller cannot set a property on the request prototype. */
export const connectorReadPrincipal = Symbol('connector-read-principal');
type ConnectorReadIdentity = { principalCode: string; projectCode: string };
const workspaceActionIdentity = Symbol('workspace-action-identity');
type WorkspaceActionRequest = { method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'; url: string; payload?: object };
type WorkspaceActionIdentity = { principalCode: string; method: string; url: string };

/** Only the verified, named action dispatcher calls this with its resolved route. */
export async function injectWorkspaceAction(app: FastifyInstance, principalCode: string, options: WorkspaceActionRequest): Promise<unknown> {
  class WorkspaceActionIncomingMessage extends Readable {}
  Object.defineProperty(WorkspaceActionIncomingMessage.prototype, workspaceActionIdentity, {
    value: { principalCode, method: options.method, url: options.url },
  });
  const response = await app.inject({ ...options, Request: WorkspaceActionIncomingMessage });
  try { return response.json(); } catch { return { ok: false, error: { code: 'agent_action_unavailable', message: '平台动作暂时不可用' } }; }
}

declare module 'fastify' {
  interface FastifyRequest {
    principal: string | null;
    authDeviceToken: string | null;
    authDeviceCode: string | null;
    authSessionCode: string | null;
    authKind: 'bearer' | 'cookie' | 'legacy' | 'connector' | 'agent' | null;
    agentGrant: RemoteMcpGrant | null;
    agentResourceUrl: string | null;
    passwordChangeRequired: boolean;
  }
}

export function unauthorized(reply: FastifyReply) {
  return reply.code(401).send({
    ok: false as const,
    error: { code: 'unauthorized', message: '认证失败' },
  });
}

/** Accept verified browser/device sessions and the scoped in-process Connector read. */
export function hasAuthenticatedSession(request: FastifyRequest): boolean {
  return (request.authKind === 'bearer' || request.authKind === 'cookie' || request.authKind === 'connector') && !!request.principal;
}

/** Exact anonymous endpoints; release filenames remain validated by the distribution handler. */
export function isPublicRoute(method: string, pathname: string): boolean {
  if (method === 'GET' && /^\/(?:api\/)?\.well-known\/agent-card\.json$/.test(pathname)) return true;
  if (method === 'GET' && ((pathname === '/health' || pathname === '/ready') || ['/cli/manifest.json', '/cli/install.ps1', '/cli/install.sh'].includes(pathname))) return true;
  if (method === 'GET' && /^\/cli\/releases\/[A-Za-z0-9][A-Za-z0-9._-]*$/.test(pathname)) return true;
  return method === 'POST' && ['/auth/login', '/auth/password-login', '/auth/web/login', '/auth/device/start', '/auth/device/token', '/auth/device/refresh', '/security/csp-report'].includes(pathname);
}

/** Resolve Bearer credentials before routes, retaining x-principal-code for non-bearer transition flows. */
export function registerAuthMiddleware(app: FastifyInstance, db: Db, connectorRoute: typeof isPublicRoute = () => false, resourceUrl?: string): void {
  const auth = createAuthUseCases(db);
  app.decorateRequest('principal', null);
  app.decorateRequest('authDeviceToken', null);
  app.decorateRequest('authDeviceCode', null);
  app.decorateRequest('authSessionCode', null);
  app.decorateRequest('authKind', null);
  app.decorateRequest('agentGrant', null);
  app.decorateRequest('agentResourceUrl', resourceUrl ?? null);
  app.decorateRequest('passwordChangeRequired', false);

  app.addHook('onRequest', async (request, reply) => {
    const path = request.url.split('?', 1)[0] ?? request.url;
    if (connectorRoute(request.method, path)) return;
    const workspace = (request.raw as { [workspaceActionIdentity]?: WorkspaceActionIdentity })[workspaceActionIdentity];
    if (workspace && request.method === workspace.method && request.url === workspace.url) {
      request.principal = workspace.principalCode;
      request.authKind = 'connector';
      return;
    }
    const grant = (request.raw as { [connectorReadPrincipal]?: ConnectorReadIdentity })[connectorReadPrincipal];
    if (grant && request.method === 'POST' && [
      `/projects/${grant.projectCode}/memory/search`,
      `/projects/${grant.projectCode}/memory/sources`,
      `/projects/${grant.projectCode}/memory/brief`,
      `/projects/${grant.projectCode}/memory/documents/read`,
    ].includes(path)) {
      request.principal = grant.principalCode;
      request.authKind = 'connector';
      return;
    }
    // Browser CSP telemetry carries no platform authority or state mutation.
    if (request.method === 'POST' && path === '/security/csp-report') return;
    // A stale Cookie must not prevent a new login; Origin protects this anonymous boundary.
    if (request.method === 'POST' && path === '/auth/web/login') {
      if (!trustedWebOrigin(request)) return reply.code(403).send({ ok: false, error: { code: 'csrf_origin_invalid', message: '请求来源无效' } });
      if (webCookieSecure(request) === null) return reply.code(403).send({ ok: false, error: { code: 'web_auth_https_required', message: '浏览器登录需要 HTTPS' } });
      if (readWebCookies(request).invalid) return unauthorized(reply);
      return;
    }
    const cookies = readWebCookies(request);
    if (cookies.invalid) return unauthorized(reply);
    // A tab can pin a read to the account it displays. This hint never establishes identity.
    const expectedUser = request.headers['x-tsp-expected-user'];
    if (expectedUser !== undefined && cookies.session === undefined) return unauthorized(reply);
    if (cookies.session !== undefined) {
      if (!isSafeMethod(request.method) && !verifyWebCsrf(request, cookies.session, cookies.csrf)) return reply.code(403).send({ ok: false, error: { code: 'csrf_invalid', message: '会话安全校验失败，请刷新后重试' } });
      // Never select Bearer/legacy as a fallback around a presented Cookie identity.
      if (request.headers.authorization !== undefined || webCookieSecure(request) === null || !/^[a-f0-9]{64}$/.test(cookies.session)) return unauthorized(reply);
      const resolved = await auth.resolveToken(cookies.session);
      if (!resolved.ok) return unauthorized(reply);
      if (expectedUser !== undefined && expectedUser !== resolved.data.principal_code) {
        return reply.header('Cache-Control', 'private, no-store').code(409).send({
          ok: false, error: { code: 'web_session_changed', message: '登录账号已切换，请重新确认当前会话' },
        });
      }
      request.principal = resolved.data.principal_code;
      request.authDeviceToken = cookies.session;
      request.authDeviceCode = resolved.data.device_code;
      request.authSessionCode = resolved.data.session_code;
      request.authKind = 'cookie';
      request.passwordChangeRequired = resolved.data.password_change_required;
      if (request.passwordChangeRequired && !['/auth/web/session', '/auth/web/logout', '/auth/whoami', '/auth/password-change', '/auth/logout'].includes(path)) {
        return reply.code(403).send({ ok: false, error: { code: 'password_change_required', message: '首次登录必须先修改密码' } });
      }
      return;
    }
    const authorization = request.headers.authorization;
    if (authorization !== undefined) {
      const match = /^Bearer\s+([^\s]+)$/i.exec(authorization);
      if (!match?.[1]) return unauthorized(reply);
      if (/^tsp_(?:agent_(?:session_)?|mcp_)[0-9a-f]{64}$/.test(match[1])) {
        if (request.method === 'GET' && /^\/(?:api\/)?\.well-known\/agent-card\.json$/.test(path)) return;
        const agentRoute = /^\/(?:api\/)?a2a(?:\/|$)/.test(path) ||
          (request.method === 'GET' && /^\/projects\/[^/]+\/agents$/.test(path)) ||
          (request.method === 'POST' && /^\/agents\/(?:[^/]+\/heartbeat|tools\/[^/]+)$/.test(path));
        if (!agentRoute) return unauthorized(reply);
        const verified = await resolveAgentToolGrant(db, match[1], resourceUrl);
        if (!verified?.agentCode || request.headers['x-agent-code'] || request.headers['x-principal-code']) return unauthorized(reply);
        request.agentGrant = verified;
        request.principal = verified.principalCode;
        request.authKind = 'agent';
        return;
      }
      const resolved = await auth.resolveToken(match[1]);
      if (!resolved.ok) return unauthorized(reply);
      request.principal = resolved.data.principal_code;
      request.authDeviceToken = match[1];
      request.authDeviceCode = resolved.data.device_code;
      request.authSessionCode = resolved.data.session_code;
      request.authKind = 'bearer';
      request.passwordChangeRequired = resolved.data.password_change_required;
      if (request.passwordChangeRequired && !new Set(['/auth/whoami', '/auth/password-change', '/auth/logout']).has(path)) {
        return reply.code(403).send({
          ok: false as const,
          error: { code: 'password_change_required', message: '首次登录必须先修改密码' },
        });
      }
      return;
    }

    const principalCode = request.headers['x-principal-code'];
    if (typeof principalCode === 'string' && principalCode.length > 0) {
      if (!allowLegacyIdentity()) {
        return reply.code(401).send({
          ok: false as const,
          error: { code: 'legacy_identity_disabled', message: 'x-principal-code 身份通道已关闭，请使用 tsp auth login 的设备凭据' },
        });
      }
      request.principal = principalCode;
      request.authKind = 'legacy';
      return;
    }

  });
  app.addHook('preHandler', async (request, reply) => {
    const path = request.url.split('?', 1)[0];
    if (isPublicRoute(request.method, path ?? '') || connectorRoute(request.method, path ?? '')) return;
    if (!request.principal) return unauthorized(reply);
  });
}

/**
 * Legacy 身份过渡通道（docs/23）：无 Bearer 凭据时允许 x-principal-code 声明身份。
 * 该通道不做凭据验证，仅限本机开发/测试使用；默认关闭，需显式开启：
 *   - 显式设置 TSP_ALLOW_LEGACY_IDENTITY=1 开启；
 *   - 未设置时仅在 NODE_ENV !== 'production' 且 TSP_ENV !== 'production' 的开发/测试环境放行。
 */
export function allowLegacyIdentity(env: NodeJS.ProcessEnv = process.env): boolean {
  const flag = env.TSP_ALLOW_LEGACY_IDENTITY;
  if (flag !== undefined && flag.length > 0) return flag === '1' || flag.toLowerCase() === 'true';
  return env.NODE_ENV !== 'production' && env.TSP_ENV !== 'production';
}

/** Route helper: only the authenticated middleware identity can act. */
export function principalOf(
  request: FastifyRequest,
  body: { principal_code?: unknown; user_code?: unknown } = {},
): string {
  if (request.principal) return request.principal;
  // Actor identity must come from the authentication middleware, never a target user/body field.
  void body;
  return '';
}
