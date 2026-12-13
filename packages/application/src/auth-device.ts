import { timingSafeEqual } from 'node:crypto';
import { and, eq, isNull, or, sql } from 'drizzle-orm';
import { schema, type Db } from '@team-synergy/persistence';
import { DomainError } from '@team-synergy/domain';
import { createPublicCode } from './public-code.js';
import { generateToken, hashToken } from './user-use-cases.js';

type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];
export type AuthDb = Db | Tx;
export const MAX_DEVICES_PER_USER = 10;
export const CLI_ACCESS_TTL_MS = 60 * 60_000;
export interface DeviceIdentity { installation_id: string; installation_secret: string; client_type: 'web' | 'cli'; platform: string }
export interface StoredDeviceIdentity { installation_id: string; installation_secret_hash: string; client_type: 'web' | 'cli'; platform: string }

export function parseDeviceIdentity(value: unknown): StoredDeviceIdentity | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new DomainError('auth_device_identity_invalid', '设备安装身份无效');
  const v = value as Record<string, unknown>;
  if (typeof v.installation_id !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(v.installation_id)
    || typeof v.installation_secret !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(v.installation_secret)
    || !['web', 'cli'].includes(String(v.client_type)) || typeof v.platform !== 'string' || !v.platform.trim() || v.platform.length > 100) {
    throw new DomainError('auth_device_identity_invalid', '设备安装身份无效');
  }
  return { installation_id: v.installation_id.toLowerCase(), installation_secret_hash: hashToken(v.installation_secret), client_type: v.client_type as 'web' | 'cli', platform: v.platform.trim() };
}

export function equalHash(a: string | null, b: string) {
  return a !== null && a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

/** Caller holds the user row lock. The execution secret and device id never change on relogin. */
export async function createDeviceLogin(tx: Tx, user: typeof schema.users.$inferSelect, deviceName: string, identity?: StoredDeviceIdentity, renewable = false) {
  if (user.status !== 'active') throw new DomainError('auth_user_disabled', '用户已禁用');
  const name = deviceName.trim();
  if (!name || name.length > 200) throw new DomainError('auth_device_name_required', '设备名称不能为空且最多 200 字符');
  let device = identity ? (await tx.select().from(schema.devices).where(and(
    eq(schema.devices.principal_id, user.id), eq(schema.devices.client_type, identity.client_type), eq(schema.devices.installation_id, identity.installation_id),
  )).for('update').limit(1))[0] : undefined;
  if (device && identity && !equalHash(device.installation_secret_hash, identity.installation_secret_hash)) throw new DomainError('auth_device_identity_mismatch', '设备安装凭据不匹配，请重新初始化客户端身份');
  if (!device || device.revoked_at) {
    const active = await tx.select({ id: schema.devices.id }).from(schema.devices).where(and(eq(schema.devices.principal_id, user.id), isNull(schema.devices.revoked_at)));
    if (active.length >= MAX_DEVICES_PER_USER) throw new DomainError('auth_device_limit_reached', `设备数量已达上限（${MAX_DEVICES_PER_USER}），请先吊销不再使用的设备`);
  }
  const timestamp = new Date().toISOString();
  if (!device) {
    [device] = await tx.insert(schema.devices).values({ code: createPublicCode(), principal_id: user.id, device_name: name,
      credential_hash: hashToken(generateToken()), legacy_session_initialized: true, created_at: timestamp, last_login_at: timestamp,
      ...identity,
    }).returning();
  } else {
    [device] = await tx.update(schema.devices).set({ last_login_at: timestamp, revoked_at: null, platform: identity?.platform }).where(eq(schema.devices.id, device.id)).returning();
  }
  if (!device) throw new DomainError('internal_error', '无法创建客户端');
  const token = generateToken();
  const refreshToken = renewable && identity?.client_type === 'cli' && !user.must_change_password ? generateToken() : undefined;
  const expiresAt = new Date(Date.parse(timestamp) + 90 * 24 * 60 * 60_000).toISOString();
  const accessExpiresAt = refreshToken ? new Date(Date.parse(timestamp) + CLI_ACCESS_TTL_MS).toISOString() : null;
  const [session] = await tx.insert(schema.deviceSessions).values({ code: createPublicCode(), device_id: device.id,
    token_hash: hashToken(token), created_at: timestamp, expires_at: expiresAt, access_expires_at: accessExpiresAt,
    refresh_token_hash: refreshToken ? hashToken(refreshToken) : null,
  }).returning();
  if (!session) throw new DomainError('internal_error', '无法创建登录会话');
  return { device_code: device.code, device_token: token, user_code: user.code, device_name: device.device_name ?? name, session_code: session.code,
    session_expires_at: expiresAt, ...(refreshToken && accessExpiresAt ? { refresh_token: refreshToken, access_expires_at: accessExpiresAt } : {}) };
}

/** One-time legacy enrollment preserves existing fixtures/credentials, never resurrects a revoked session. */
export async function resolveSessionToken(db: AuthDb, token: string) {
  if (!token) return undefined;
  const tokenHash = hashToken(token);
  const { deviceSessions, devices, users } = schema;
  // Resolve a single live snapshot per request. Login and refresh secrets stay out of the result.
  const lookup = (includePrevious: boolean) => db.select({
    session: {
      id: deviceSessions.id, code: deviceSessions.code, revoked_at: deviceSessions.revoked_at,
      expires_at: deviceSessions.expires_at,
      access_expires_at: sql<string | null>`case when ${deviceSessions.token_hash} = ${tokenHash}
        then ${deviceSessions.access_expires_at} else coalesce(${deviceSessions.previous_access_expires_at}, '') end`,
    },
    device: {
      id: devices.id, code: devices.code, principal_id: devices.principal_id,
      client_type: devices.client_type, revoked_at: devices.revoked_at,
    },
    user: {
      id: users.id, code: users.code, status: users.status, must_change_password: users.must_change_password,
      deleted_at: users.deleted_at, pending_deletion: users.pending_deletion,
    },
  }).from(deviceSessions)
    .innerJoin(devices, eq(devices.id, deviceSessions.device_id))
    .leftJoin(users, eq(users.id, devices.principal_id))
    .where(or(eq(deviceSessions.token_hash, tokenHash),
      includePrevious ? eq(deviceSessions.previous_access_token_hash, tokenHash) : undefined)).limit(1);
  let [resolved] = await lookup(true);
  if (!resolved) {
    await db.transaction(async tx => {
      const [legacy] = await tx.select().from(schema.devices).where(eq(schema.devices.credential_hash, tokenHash)).for('update').limit(1);
      if (!legacy || legacy.legacy_session_initialized || legacy.revoked_at) return;
      await tx.insert(schema.deviceSessions).values({ code: createPublicCode(), device_id: legacy.id, token_hash: tokenHash, created_at: legacy.created_at }).onConflictDoNothing();
      await tx.update(schema.devices).set({ legacy_session_initialized: true, last_login_at: legacy.last_login_at ?? legacy.created_at }).where(eq(schema.devices.id, legacy.id));
    });
    [resolved] = await lookup(false);
  }
  if (!resolved) return undefined;
  const { session, device, user } = resolved;
  const now = Date.now();
  const expired = (value: string | null) => value !== null && !(Date.parse(value) > now);
  if (device.revoked_at || session.revoked_at || expired(session.expires_at) || expired(session.access_expires_at)) return undefined;
  if (!user || user.status !== 'active') throw new DomainError('auth_user_disabled', '用户不存在或已禁用');
  return { device, session, user };
}

export async function revokeStableDevice(db: AuthDb, deviceId: bigint) {
  const timestamp = new Date().toISOString();
  await db.update(schema.devices).set({ revoked_at: timestamp, legacy_session_initialized: true }).where(eq(schema.devices.id, deviceId));
  await db.update(schema.deviceSessions).set({ revoked_at: timestamp }).where(and(eq(schema.deviceSessions.device_id, deviceId), isNull(schema.deviceSessions.revoked_at)));
  await db.update(schema.runLeases).set({ revoked_at: timestamp }).where(and(eq(schema.runLeases.device_id, deviceId), isNull(schema.runLeases.revoked_at)));
}
