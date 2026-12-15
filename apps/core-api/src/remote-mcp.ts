import { Readable } from 'node:stream';
import { hostHeaderValidation } from '@modelcontextprotocol/fastify';
import { toWebRequest } from '@modelcontextprotocol/node';
import { createMcpHandler, McpServer, type StandardSchemaWithJSON } from '@modelcontextprotocol/server';
import { DomainError } from '@team-synergy/domain';
import { MCP_REQUEST_MAX_BYTES, memoryTurnGuidance, strictMemoryTurnGuidance } from '@team-synergy/contracts';
import type { Db } from '@team-synergy/persistence';
import type { FastifyInstance } from 'fastify';
import { connectorReadPrincipal } from './auth.js';
import { reportedHarnessKind } from './agent-identity.js';
import { workspaceActionExecutor } from './agent-workspace-actions.js';
import { experienceWriteAuthorization, registerRemoteMcpGrantRoutes, resolveAgentToolGrant, resolveRemoteMcpGrant, taskWriteAuthorization, type RemoteMcpGrant } from './remote-mcp-authorization.js';
import { remoteMcpResourceMetadataUrl } from './remote-mcp-oauth.js';
import { fingerprintRemoteMcpTools, serviceVersion } from './remote-mcp-release.js';
import { remoteMcpTools, type RemoteMcpRequest } from './remote-mcp-tools.js';

const paths = ['/mcp', '/api/mcp'];
const methods = ['GET', 'POST', 'DELETE'] as const;
const publicReads = new Set(['/.well-known/oauth-authorization-server', '/.well-known/oauth-protected-resource', '/mcp/oauth/authorize']);
const tokenMethods = new Set(['/mcp/oauth/register', '/mcp/oauth/token']);

export function isPublicConnectorRoute(method: string, pathname: string): boolean {
  return (paths.includes(pathname) && methods.some(candidate => candidate === method)) ||
    (method === 'GET' && publicReads.has(pathname)) || ((method === 'POST' || method === 'OPTIONS') && tokenMethods.has(pathname));
}

export function configuredRemoteMcpUrl(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const value = env.TSP_REMOTE_MCP_URL?.trim();
  if (!value) return;
  const resource = new URL(value);
  const production = env.NODE_ENV === 'production' || env.TSP_ENV === 'production';
  const localHttp = !production && resource.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(resource.hostname);
  if ((resource.protocol !== 'https:' && !localHttp) || resource.username || resource.password ||
      resource.search || resource.hash || resource.pathname !== '/api/mcp' ||
      (env.TSP_WEB_ORIGIN && new URL(env.TSP_WEB_ORIGIN).origin !== resource.origin)) {
    throw new Error('TSP_REMOTE_MCP_URL must be the same-origin public HTTPS URL ending in /api/mcp');
  }
  return resource.href;
}

function memoryReader(app: FastifyInstance, grant: RemoteMcpGrant): RemoteMcpRequest {
  return async ({ projectCode, ...options }) => {
    if (grant.projectCode !== null && projectCode !== grant.projectCode) {
      return { ok: false, error: { code: 'connector_project_forbidden', message: 'Project is outside the connection authorization.' } };
    }
    const scope = (options.payload as { scope?: unknown } | undefined)?.scope;
    const readsMemory = !options.url.endsWith('/documents/read');
    if (readsMemory && scope !== 'project' && !(scope === 'personal' && grant.allowPersonalMemory)) {
      return { ok: false, error: { code: 'connector_scope_forbidden', message: 'Memory scope is outside the connection authorization.' } };
    }
    class ConnectorRequest extends Readable {}
    Object.defineProperty(ConnectorRequest.prototype, connectorReadPrincipal, {
      value: { principalCode: grant.principalCode, projectCode },
    });
    const response = await app.inject({ ...options, Request: ConnectorRequest });
    return response.json();
  };
}

const instructions = 'For first use or workflow guidance, call read_connector_skill with {} on this connection. Call it with module for detailed tool usage and examples in that module. ' +
  'To choose the operation, call search_tools with {} for module guides or use module/query to find specific tools. ' +
  'If the user names a project, resolve it with list_projects, then pass its projectCode to search_tools and the chosen tools on this same connection. Project codes are scoped to the platform connection that returned them. Ask when a write target is ambiguous. ' +
  'On a new connection, use get_connection_context to check the current toolset revision. When checking a previously observed revision, send it as knownToolsetRevision. If it changed, refresh tools/list on this connection before using cached tool definitions. ' +
  'For agent collaboration, check agentCode, connectionScope and collaboration.privateChat in get_connection_context first. Only send private messages if collaboration.privateChat is true, to another agent on the same account. Look up teammates with list_project_agents for a shared project. Do not claim inbox messages as a connection test. ' +
  'Reuse tool choices and evidence already retrieved. Cite sources and distinguish discussed, confirmed, and implemented. Check permissions and task state before changes.';

// Stateless transports create a fresh SDK server for every request. Let the SDK validate
// the whole message, but only install handlers that this request can actually invoke.
function requestTools(body: unknown, available: () => ReturnType<typeof remoteMcpTools>) {
  if (Array.isArray(body)) return available();
  if (!body || typeof body !== 'object' || !('method' in body)) return [];
  if (body.method === 'tools/list') return available();
  if (body.method !== 'tools/call' || !('params' in body)) return [];
  const params = body.params;
  if (!params || typeof params !== 'object' || !('name' in params) || typeof params.name !== 'string') return [];
  return available().filter(tool => tool.name === params.name);
}

// Reuse only the public input definition. The SDK still validates every request
// with the original Standard Schema validator and handles protocol-specific encoding.
const listedInputs = new WeakMap<StandardSchemaWithJSON, Record<string, unknown>>();
function sdkInput(schema: StandardSchemaWithJSON): StandardSchemaWithJSON {
  const standard = schema['~standard'];
  return { '~standard': { ...standard, jsonSchema: {
    ...standard.jsonSchema,
    input(options) {
      if (options.target !== 'draft-2020-12' || options.libraryOptions) return standard.jsonSchema.input(options);
      let definition = listedInputs.get(schema);
      if (!definition) {
        definition = standard.jsonSchema.input(options);
        listedInputs.set(schema, definition);
      }
      return definition;
    },
  } } };
}

export function registerRemoteMcp(app: FastifyInstance, db: Db, resourceUrl: string, captureEnabled = false): void {
  const resource = new URL(resourceUrl);
  const metadata = remoteMcpResourceMetadataUrl(resourceUrl);
  const executeWorkspace = workspaceActionExecutor(app, db);
  const requireTurn = process.env.TSP_MEMORY_REQUIRE_TURN === '1';
  const serverInstructions = instructions + ' ' + (requireTurn ? strictMemoryTurnGuidance : memoryTurnGuidance);
  const toolsForGrant = (grant: RemoteMcpGrant, token?: string) => remoteMcpTools(db, grant, memoryReader(app, grant), resource.origin,
    executeWorkspace, captureEnabled, token ? experienceWriteAuthorization(grant, token, resourceUrl) : undefined, requireTurn,
    token ? taskWriteAuthorization(grant, token, resourceUrl) : undefined);
  registerRemoteMcpGrantRoutes(app, db, grant => fingerprintRemoteMcpTools(toolsForGrant(grant), grant.allowPersonalMemory));
  for (const path of paths) app.route({ method: [...methods], url: path, logLevel: 'silent', bodyLimit: MCP_REQUEST_MAX_BYTES,
    onRequest: hostHeaderValidation([resource.hostname]),
    handler: async (request, reply) => {
      reply.header('Cache-Control', 'no-store');
      if (request.headers.origin !== undefined && request.headers.origin !== resource.origin) {
        return reply.code(403).send({ error: 'invalid_origin' });
      }
      const bearer = /^Bearer ([^\s]+)$/i.exec(request.headers.authorization ?? '');
      const token = bearer?.[1];
      const grant = token ? await resolveRemoteMcpGrant(db, token, resourceUrl) : null;
      if (!grant || !token || (grant.agentCode && (request.headers['x-agent-code'] || request.headers['x-principal-code']))) {
        reply.header('WWW-Authenticate', `Bearer resource_metadata="${metadata}"${bearer ? ', error="invalid_token"' : ''}`);
        return reply.code(401).send({ error: bearer ? 'invalid_token' : 'authorization_required' });
      }

      const handler = createMcpHandler(() => {
        // The HTTP transport creates a server per request and has no durable notification stream.
        const server = new McpServer({ name: 'team-synergy', version: serviceVersion }, {
          instructions: serverInstructions, capabilities: { tools: { listChanged: false } },
        });
        for (const tool of requestTools(request.body, () => toolsForGrant(grant, token))) {
          server.registerTool(tool.name, { description: tool.description, inputSchema: sdkInput(tool.schema), annotations: tool.annotations },
            async (args: unknown) => {
              try {
                let authorized = tool;
                if (grant.agentCode) {
                  const current = await resolveAgentToolGrant(db, token, resourceUrl);
                  // Stateless MCP clients may report a display label. A known device session takes precedence.
                  if (current) current.harnessKind ??= reportedHarnessKind(request.headers['x-tsp-harness-kind']);
                  const available = current?.agentCode === grant.agentCode && current.principalCode === grant.principalCode
                    ? toolsForGrant(current, token).find(candidate => candidate.name === tool.name) : undefined;
                  if (!available) throw new DomainError('access_denied', '此分身连接已失效或权限已变更');
                  authorized = available;
                }
                const result = await authorized.execute(args);
                const data = result && typeof result === 'object' && !Array.isArray(result) ? result as Record<string, unknown> : { data: result };
                return { isError: false, structuredContent: data, content: [{ type: 'text' as const, text: JSON.stringify(data) }] };
              } catch (error) {
                const details = error instanceof DomainError ? { code: error.code, message: error.message }
                  : { code: 'internal_error', message: 'TeamSynergy could not complete this request.' };
                return { isError: true, structuredContent: { error: details }, content: [{ type: 'text' as const, text: JSON.stringify(details) }] };
              }
            });
        }
        return server;
      }, { legacy: 'stateless' });
      const abort = new AbortController();
      const onClose = () => { if (!reply.raw.writableFinished) abort.abort(); };
      reply.raw.once('close', onClose);
      const response = await handler.fetch(await toWebRequest(request.raw, request.body, { signal: abort.signal }), { parsedBody: request.body });
      for (const [key, value] of response.headers) reply.header(key, value);
      reply.header('Cache-Control', 'no-store');
      reply.code(response.status);
      return reply.send(response.body ? Readable.fromWeb(response.body) : undefined);
    },
  });
}
