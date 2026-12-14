import type Database from 'better-sqlite3';
import type { Context, MiddlewareHandler } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { eq } from 'drizzle-orm';
import type { UserDTO } from '@luobi/shared';
import { isTrustedGatewayRequest } from '../config.js';
import { getSqlite, type AppDb } from '../db/index.js';
import { sessions, users } from '../db/schema.js';
import { generateId, generateSessionToken, hashToken } from './crypto.js';

export const SESSION_COOKIE_NAME = 'luobi_session';
const SESSION_TTL_DAYS = 14;

export interface AuthVariables {
  currentUser: UserDTO;
  sessionId: string;
}

interface AuthSessionJoinRow {
  session_id: string;
  session_expires_at: string;
  user_id: string | null;
  user_username: string | null;
  user_display_name: string | null;
  user_role: string | null;
  user_status: string | null;
  user_created_at: string | null;
  user_updated_at: string | null;
}

interface AuthPreparedStatements {
  findSessionWithUser: Database.Statement<[string], AuthSessionJoinRow>;
  deleteSessionById: Database.Statement<[string]>;
}

const authStmtCache = new WeakMap<Database.Database, AuthPreparedStatements>();

function getAuthStatements(sqlite: Database.Database): AuthPreparedStatements {
  let stmts = authStmtCache.get(sqlite);
  if (!stmts) {
    stmts = {
      findSessionWithUser: sqlite.prepare<[string], AuthSessionJoinRow>(
        `SELECT
           s.id AS session_id,
           s.expires_at AS session_expires_at,
           u.id AS user_id,
           u.username AS user_username,
           u.display_name AS user_display_name,
           u.role AS user_role,
           u.status AS user_status,
           u.created_at AS user_created_at,
           u.updated_at AS user_updated_at
         FROM sessions s
         LEFT JOIN users u ON u.id = s.user_id
         WHERE s.token_hash = ?`,
      ),
      deleteSessionById: sqlite.prepare<[string]>(`DELETE FROM sessions WHERE id = ?`),
    };
    authStmtCache.set(sqlite, stmts);
  }
  return stmts;
}

export function toUserDTO(row: typeof users.$inferSelect): UserDTO {
  return {
    id: row.id,
    username: row.username,
    displayName: row.displayName,
    role: row.role === 'admin' ? 'admin' : 'author',
    status: row.status === 'disabled' ? 'disabled' : 'active',
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export function createUserSession(db: AppDb, userId: string): { token: string; expiresAt: Date } {
  const token = generateSessionToken();
  const now = new Date();
  const expiresAt = new Date(now.getTime() + SESSION_TTL_DAYS * 24 * 60 * 60 * 1000);
  db.insert(sessions)
    .values({
      id: generateId(),
      userId,
      tokenHash: hashToken(token),
      expiresAt: expiresAt.toISOString(),
      createdAt: now.toISOString(),
    })
    .run();
  return { token, expiresAt };
}

export function setSessionCookie(
  c: Context,
  token: string,
  expiresAt: Date,
  trustProxy = false,
  trustGatewayHeaders = false,
): void {
  // 与 app.ts 共用 isTrustedGatewayRequest 可信对端判据：仅当信任开关开启且（有 socket 时）对端为本机环回才采信 x-forwarded-proto
  const incoming = (
    c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined
  )?.incoming;
  const forwardedProtoRaw =
    trustProxy && isTrustedGatewayRequest(incoming, { trustGatewayHeaders })
      ? c.req.header('x-forwarded-proto')
      : undefined;
  const forwardedProto = forwardedProtoRaw?.split(',')[0]?.trim().toLowerCase();
  const isHttps = c.req.url.startsWith('https://') || forwardedProto === 'https';
  setCookie(c, SESSION_COOKIE_NAME, token, {
    httpOnly: true,
    sameSite: 'Lax',
    secure: isHttps,
    path: '/',
    expires: expiresAt,
  });
}

export function clearSessionCookie(c: Context): void {
  deleteCookie(c, SESSION_COOKIE_NAME, { path: '/' });
}

export function revokeUserSessions(db: AppDb, userId: string): void {
  db.delete(sessions).where(eq(sessions.userId, userId)).run();
}

/**
 * 鉴权中间件：不缓存放行决定，每请求直接执行单条预编译 JOIN SQL 实时核验，
 * 确保双槽位重叠期内撤销会话、停用账号与降权零窗口强一致生效。
 */
export function requireAuth(db: AppDb): MiddlewareHandler<{ Variables: AuthVariables }> {
  const sqlite = getSqlite(db);
  const stmts = getAuthStatements(sqlite);

  return async (c, next) => {
    const token = getCookie(c, SESSION_COOKIE_NAME);
    if (!token) {
      return c.json({ error: '请先登录后再继续操作' }, 401);
    }
    const tokenHash = hashToken(token);
    const row = stmts.findSessionWithUser.get(tokenHash);
    if (!row) {
      clearSessionCookie(c);
      return c.json({ error: '登录已失效，请重新登录' }, 401);
    }
    if (Date.parse(row.session_expires_at) <= Date.now()) {
      stmts.deleteSessionById.run(row.session_id);
      clearSessionCookie(c);
      return c.json({ error: '登录已过期，请重新登录' }, 401);
    }
    if (!row.user_id || row.user_status !== 'active') {
      stmts.deleteSessionById.run(row.session_id);
      clearSessionCookie(c);
      return c.json({ error: '账号已被停用或不存在，请联系管理员' }, 403);
    }

    c.set('currentUser', {
      id: row.user_id,
      username: row.user_username ?? '',
      displayName: row.user_display_name ?? '',
      role: row.user_role === 'admin' ? 'admin' : 'author',
      status: 'active',
      createdAt: row.user_created_at ?? '',
      updatedAt: row.user_updated_at ?? '',
    });
    c.set('sessionId', row.session_id);
    await next();
  };
}

export function requireAdmin(): MiddlewareHandler<{ Variables: AuthVariables }> {
  return async (c, next) => {
    const user = c.get('currentUser');
    if (!user || user.role !== 'admin') {
      return c.json({ error: '仅管理员可执行此操作' }, 403);
    }
    await next();
  };
}
