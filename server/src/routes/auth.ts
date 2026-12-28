import { Hono, type Context } from 'hono';
import type Database from 'better-sqlite3';
import { desc, eq } from 'drizzle-orm';
import { z } from 'zod';
import { isTrustedGatewayRequest, type AppConfig } from '../config.js';
import type { AppDb } from '../db/index.js';
import { sessions, users, works } from '../db/schema.js';
import { warmCoverVariantsInBackground } from '../lib/cover-gen.js';
import {
  KdfConcurrencyLimitError,
  hashPasswordAsync,
  verifyPasswordAsync,
} from '../lib/crypto.js';
import {
  clearSessionCookie,
  createUserSession,
  requireAuth,
  revokeUserSessions,
  setSessionCookie,
  toUserDTO,
  type AuthVariables,
} from '../lib/auth.js';

const LoginSchema = z.object({
  username: z.string().trim().min(1, '请输入登录账号').max(64),
  password: z.string().min(1, '请输入密码').max(128),
});

const ChangePasswordSchema = z.object({
  currentPassword: z.string().min(1, '请输入当前密码'),
  newPassword: z.string().min(6, '新密码至少需要 6 位').max(128),
});

interface RateLimitEntry {
  count: number;
  resetAt: number;
}

const MAX_RATE_LIMIT_ENTRIES = 5000;
const MAX_ACCOUNT_FAILURES = 15;
const MAX_IP_FAILURES = 45;
const WINDOW_MS = 1 * 60 * 1000;

/**
 * 提取登录限流客户端 IP（单进程内存维度）：
 * - 与 app.ts / lib/auth.ts 共用 isTrustedGatewayRequest 判据，仅在信任网关头且对端为本机环回时采信网关清洗后的 x-real-ip；
 * - 否则退回直连 socket 地址，绝不信任未清洗的外部代理头。
 */
function extractClientIp(c: Context, config: AppConfig): string | null {
  const incoming = (
    c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined
  )?.incoming;
  if (isTrustedGatewayRequest(incoming, config)) {
    const realIp = c.req.header('x-real-ip')?.trim();
    if (realIp) return realIp;
  }
  const remoteAddress = incoming?.socket?.remoteAddress?.trim();
  return remoteAddress || null;
}

function pruneRateLimitMap(
  map: Map<string, RateLimitEntry>,
  now: number,
  lockThreshold: number,
): void {
  for (const [k, v] of map) {
    if (v.resetAt <= now) {
      map.delete(k);
    }
  }
  if (map.size < MAX_RATE_LIMIT_ENTRIES) return;
  // 优先驱逐未达到锁定阈值的低计数记录，绝不驱逐已锁定账号/IP 记录防止暴力破解绕过
  for (const [k, v] of map) {
    if (map.size < MAX_RATE_LIMIT_ENTRIES) break;
    if (v.count < lockThreshold) {
      map.delete(k);
    }
  }
}

export function createAuthRoutes(
  db: AppDb,
  sqlite: Database.Database,
  config: AppConfig,
): Hono<{ Variables: AuthVariables }> {
  const app = new Hono<{ Variables: AuthVariables }>();
  // 单进程内存维度双键限流（账号维度与客户端 IP 维度独立计数，各有界上限 5000 + 过期驱逐）
  const accountFailures = new Map<string, RateLimitEntry>();
  const ipFailures = new Map<string, RateLimitEntry>();

  function checkLimit(map: Map<string, RateLimitEntry>, key: string, maxCount: number): boolean {
    const now = Date.now();
    const entry = map.get(key);
    if (!entry) {
      if (map.size >= MAX_RATE_LIMIT_ENTRIES) {
        pruneRateLimitMap(map, now, maxCount);
        // 满表且全部为有效锁定记录时拒绝新未知键，防内存膨胀与驱逐绕过
        if (map.size >= MAX_RATE_LIMIT_ENTRIES) return false;
      }
      return true;
    }
    if (entry.resetAt <= now) {
      map.delete(key);
      return true;
    }
    return entry.count < maxCount;
  }

  function recordLimit(
    map: Map<string, RateLimitEntry>,
    key: string,
    lockThreshold: number,
  ): void {
    const now = Date.now();
    const entry = map.get(key);
    if (!entry || entry.resetAt <= now) {
      if (map.size >= MAX_RATE_LIMIT_ENTRIES) {
        pruneRateLimitMap(map, now, lockThreshold);
        if (map.size >= MAX_RATE_LIMIT_ENTRIES) return;
      }
      map.set(key, { count: 1, resetAt: now + WINDOW_MS });
    } else {
      entry.count += 1;
      // 刷新活跃顺序
      map.delete(key);
      map.set(key, entry);
    }
  }

  app.post('/login', async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = LoginSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: parsed.error.issues[0]?.message || '登录参数有误' }, 400);
    }

    const accountKey = `u:${parsed.data.username.toLowerCase()}`;
    const clientIp = extractClientIp(c, config);
    const ipKey = clientIp ? `ip:${clientIp}` : null;

    if (
      !checkLimit(accountFailures, accountKey, MAX_ACCOUNT_FAILURES) ||
      (ipKey && !checkLimit(ipFailures, ipKey, MAX_IP_FAILURES))
    ) {
      return c.json({ error: '密码尝试次数过多，请 1 分钟后再试' }, 429);
    }

    const userRow = db
      .select()
      .from(users)
      .where(eq(users.username, parsed.data.username))
      .get();

    if (!userRow) {
      recordLimit(accountFailures, accountKey, MAX_ACCOUNT_FAILURES);
      if (ipKey) recordLimit(ipFailures, ipKey, MAX_IP_FAILURES);
      return c.json({ error: '账号或密码错误' }, 401);
    }

    let passwordValid = false;
    try {
      // 异步 KDF 在事务外运行，绝不阻塞事件循环或占用 SQLite 写锁
      passwordValid = await verifyPasswordAsync(parsed.data.password, userRow.passwordHash);
    } catch (err) {
      if (err instanceof KdfConcurrencyLimitError) {
        return c.json({ error: '当前登录验证繁忙，请稍后再试' }, 429);
      }
      throw err;
    }

    if (!passwordValid) {
      recordLimit(accountFailures, accountKey, MAX_ACCOUNT_FAILURES);
      if (ipKey) recordLimit(ipFailures, ipKey, MAX_IP_FAILURES);
      return c.json({ error: '账号或密码错误' }, 401);
    }
    if (userRow.status !== 'active') {
      return c.json({ error: '该账号已被停用，请联系管理员' }, 403);
    }

    // 签发会话前在短写事务内复核 passwordHash 与 active 状态，消除异步 KDF 期间的改密/停用竞态
    const issueResult = sqlite
      .transaction(() => {
        const fresh = db.select().from(users).where(eq(users.id, userRow.id)).get();
        if (!fresh || fresh.status !== 'active') {
          return { kind: 'disabled' as const };
        }
        if (fresh.passwordHash !== userRow.passwordHash) {
          return { kind: 'password_changed' as const };
        }
        const session = createUserSession(db, fresh.id);
        return { kind: 'ok' as const, user: fresh, session };
      })
      .immediate();

    if (issueResult.kind === 'disabled') {
      return c.json({ error: '该账号已被停用，请联系管理员' }, 403);
    }
    if (issueResult.kind === 'password_changed') {
      return c.json({ error: '账号密码已变更，请重新登录' }, 401);
    }

    accountFailures.delete(accountKey);
    setSessionCookie(
      c,
      issueResult.session.token,
      issueResult.session.expiresAt,
      config.trustProxy,
      Boolean(config.trustGatewayHeaders),
    );
    // 登录响应发回后在下一事件循环非阻塞预热该作者首屏前 12 部作品的 WebP 缩略图，避免拖慢登录响应同时抢跑封面请求 RTT
    try {
      const coverRows = db
        .select({ coverImageFile: works.coverImageFile })
        .from(works)
        .where(eq(works.ownerId, issueResult.user.id))
        .orderBy(desc(works.updatedAt))
        .limit(12)
        .all();
      const coverFiles = coverRows
        .map((r) => r.coverImageFile)
        .filter((f): f is string => Boolean(f));
      if (coverFiles.length > 0) {
        setImmediate(() => {
          warmCoverVariantsInBackground(config.coversDir, coverFiles, ['thumb']);
        });
      }
    } catch {
      // 预热异常绝不影响正常登录
    }
    return c.json({ user: toUserDTO(issueResult.user) });
  });

  app.post('/logout', requireAuth(db), async (c) => {
    const sessionId = c.get('sessionId');
    db.delete(sessions).where(eq(sessions.id, sessionId)).run();
    clearSessionCookie(c);
    return c.json({ ok: true });
  });

  app.get('/me', requireAuth(db), async (c) => {
    return c.json({ user: c.get('currentUser') });
  });

  app.post('/change-password', requireAuth(db), async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = ChangePasswordSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: parsed.error.issues[0]?.message || '参数无效' }, 400);
    }

    const currentUser = c.get('currentUser');
    const currentSessionId = c.get('sessionId');
    const userRow = db.select().from(users).where(eq(users.id, currentUser.id)).get();
    if (!userRow || userRow.status !== 'active') {
      clearSessionCookie(c);
      return c.json({ error: '账号已被停用或不存在，请联系管理员' }, 403);
    }

    let currentValid = false;
    let nextPasswordHash = '';
    try {
      currentValid = await verifyPasswordAsync(parsed.data.currentPassword, userRow.passwordHash);
      if (!currentValid) {
        return c.json({ error: '当前密码不正确' }, 400);
      }
      nextPasswordHash = await hashPasswordAsync(parsed.data.newPassword);
    } catch (err) {
      if (err instanceof KdfConcurrencyLimitError) {
        return c.json({ error: '当前安全校验繁忙，请稍后再试' }, 429);
      }
      throw err;
    }

    const now = new Date().toISOString();
    // 在短写事务内复核原密码哈希、账号状态与当前会话仍有效，再原子更新密码、撤销旧会话并签发新会话
    const txRes = sqlite
      .transaction(() => {
        const fresh = db.select().from(users).where(eq(users.id, currentUser.id)).get();
        if (!fresh || fresh.status !== 'active') {
          return { kind: 'disabled' as const };
        }
        const liveSession = sqlite
          .prepare<[string, string], { id: string; expiresAt: string }>(
            `SELECT id, expires_at AS expiresAt FROM sessions WHERE id = ? AND user_id = ?`,
          )
          .get(currentSessionId, currentUser.id);
        if (!liveSession || Date.parse(liveSession.expiresAt) <= Date.now()) {
          if (liveSession) {
            sqlite.prepare(`DELETE FROM sessions WHERE id = ?`).run(liveSession.id);
          }
          return { kind: 'session_revoked' as const };
        }
        if (fresh.passwordHash !== userRow.passwordHash) {
          return { kind: 'password_changed' as const };
        }

        db.update(users)
          .set({
            passwordHash: nextPasswordHash,
            updatedAt: now,
          })
          .where(eq(users.id, currentUser.id))
          .run();

        revokeUserSessions(db, currentUser.id);
        return { kind: 'ok' as const, session: createUserSession(db, currentUser.id) };
      })
      .immediate();

    if (txRes.kind === 'disabled') {
      clearSessionCookie(c);
      return c.json({ error: '账号已被停用或不存在，请联系管理员' }, 403);
    }
    if (txRes.kind === 'session_revoked') {
      clearSessionCookie(c);
      return c.json({ error: '登录已失效，请重新登录' }, 401);
    }
    if (txRes.kind === 'password_changed') {
      clearSessionCookie(c);
      return c.json({ error: '账号密码已在其他位置变更，请重新登录后再试' }, 409);
    }

    setSessionCookie(
      c,
      txRes.session.token,
      txRes.session.expiresAt,
      config.trustProxy,
      Boolean(config.trustGatewayHeaders),
    );
    return c.json({ ok: true });
  });

  return app;
}
