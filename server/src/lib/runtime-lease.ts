import type Database from 'better-sqlite3';
import { generateId } from './crypto.js';

/** 进程心跳周期（毫秒） */
export const LEASE_HEARTBEAT_INTERVAL_MS = 5_000;
/** 进程/会话租约超时阈值（毫秒）：超过此时间无心跳即判定前任已崩溃，可由新槽位接管清理 */
export const LEASE_TTL_MS = 30_000;
/** 跨槽位全局同时活跃流式生成上限（小豹对话、正文工具和自由对话合计） */
export const MAX_CONCURRENT_CHAT_STREAMS_GLOBAL = 48;
/** 跨槽位单用户同时活跃小豹流式对话上限 */
export const MAX_CONCURRENT_CHAT_STREAMS_PER_USER = 3;
/** 跨槽位单用户同时活跃正文独立 AI 工具上限（与右侧小豹对话完全隔离，互不挤占） */
export const MAX_CONCURRENT_EDITOR_AI_STREAMS_PER_USER = 5;
/** 正文独立 AI 工具租约键前缀 */
export const EDITOR_AI_LEASE_PREFIX = 'editor-ai:';
export const FREE_CHAT_LEASE_PREFIX = 'free-chat:';
export const MAX_CONCURRENT_FREE_CHAT_PER_USER = 5;

export type AcquireChatStreamOutcome = 'acquired' | 'session_busy' | 'work_busy' | 'user_limit' | 'global_limit';

/**
 * 跨槽位共享运行实例与会话租约管理器：
 * - 在双槽位（A/B）平滑发布重叠期内，让新老两个服务实例共享同一 SQLite 视图；
 * - 保护仍在运行/排空中的老槽位所持有的在途交稿（preparing）与记忆任务（running），避免被新槽位误判崩溃而清理；
 * - 跨进程强制执行小豹同会话单流并发锁（409），避免切换瞬间同一会话在 A/B 两个槽位同时生成。
 */
export class RuntimeLeaseManager {
  readonly instanceId: string;
  private timer: ReturnType<typeof setInterval> | null = null;
  private stopped = false;

  constructor(
    private readonly sqlite: Database.Database,
    private readonly ttlMs: number = LEASE_TTL_MS,
    private readonly heartbeatIntervalMs: number = LEASE_HEARTBEAT_INTERVAL_MS,
  ) {
    this.instanceId = generateId();
  }

  /** 启动并立即向共享数据库注册本实例心跳 */
  start(): void {
    this.stopped = false;
    this.registerOrRenew();
    if (this.timer) return;
    this.timer = setInterval(() => {
      if (this.stopped) return;
      try {
        this.registerOrRenew();
      } catch {
        // 数据库关闭期间忽略心跳异常
      }
    }, Math.max(500, this.heartbeatIntervalMs));
    this.timer.unref();
  }

  /** 注册或续期当前实例心跳 */
  registerOrRenew(): void {
    const now = new Date().toISOString();
    this.sqlite
      .prepare(
        `INSERT INTO runtime_instances(id, pid, started_at, heartbeat_at)
         VALUES(?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET heartbeat_at = excluded.heartbeat_at`,
      )
      .run(this.instanceId, process.pid, now, now);
  }

  /** 获取当前活跃实例的租约判定截止时间（早于该时间视为已崩溃） */
  getActiveCutoffIso(nowMs = Date.now()): string {
    return new Date(nowMs - this.ttlMs).toISOString();
  }

  /** 清理超过租约时间未续期的僵尸实例记录 */
  pruneExpiredInstances(nowMs = Date.now()): void {
    const cutoff = this.getActiveCutoffIso(nowMs);
    this.sqlite
      .prepare(`DELETE FROM runtime_instances WHERE heartbeat_at < ? AND id != ?`)
      .run(cutoff, this.instanceId);
  }

  /**
   * 跨进程原子抢占会话流式生成锁并强制执行全局/单用户有效并发限额：
   * 1. 先清理全表所有已过期或持有者已失活的陈旧租约，避免孤儿记录占用名额；
   * 2. 同会话并发返回 'session_busy'（409）；
   * 3. 通过 LEFT JOIN chat_sessions + COALESCE(NULLIF(a.user_id,''), cs.owner_id) 准确归属旧槽空 user_id 流，
   *    超全局上限（默认 48）返回 'global_limit'（429），超单用户分桶上限（小豹 3、编辑器 AI 和自由对话各 5）返回 'user_limit'（429）；
   * 注：仅新版槽位的新流准入执行上述限额，旧版槽位在排空或回切期内不执行限额校验。
   */
  tryAcquireChatStreamWithLimits(
    sessionId: string,
    userId: string,
    limits?: { maxGlobal?: number; maxPerUser?: number; leaseToken?: string; workId?: string },
  ): AcquireChatStreamOutcome {
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const cutoff = this.getActiveCutoffIso(nowMs);
    const maxGlobal = limits?.maxGlobal ?? MAX_CONCURRENT_CHAT_STREAMS_GLOBAL;
    const isFreeChat = sessionId.startsWith(FREE_CHAT_LEASE_PREFIX);
    const maxPerUser = limits?.maxPerUser ??
      (isFreeChat ? MAX_CONCURRENT_FREE_CHAT_PER_USER : MAX_CONCURRENT_CHAT_STREAMS_PER_USER);
    const leaseToken = limits?.leaseToken ?? '';

    return this.sqlite
      .transaction((): AcquireChatStreamOutcome => {
        // 先全局清理所有超时未续期或持有者已失活的陈旧流租约
        this.sqlite
          .prepare(
            `DELETE FROM active_chat_streams
             WHERE heartbeat_at < ?
                OR owner_instance_id NOT IN (
                  SELECT id FROM runtime_instances WHERE heartbeat_at >= ?
                )`,
          )
          .run(cutoff, cutoff);

        const existingSameSession = this.sqlite
          .prepare<[string], { session_id: string }>(
            `SELECT session_id FROM active_chat_streams WHERE session_id = ?`,
          )
          .get(sessionId);
        if (existingSameSession) {
          return 'session_busy';
        }

        const workId = isFreeChat ? '' : limits?.workId?.trim() ?? '';
        if (workId && !sessionId.startsWith(EDITOR_AI_LEASE_PREFIX) &&
            !workId.startsWith(EDITOR_AI_LEASE_PREFIX) && this.activeSessionForWork(workId)) {
          return 'work_busy';
        }

        const globalCount =
          this.sqlite
            .prepare<[], { cnt: number }>(`SELECT COUNT(*) AS cnt FROM active_chat_streams`)
            .get()?.cnt ?? 0;
        if (globalCount >= maxGlobal) {
          return 'global_limit';
        }

        const trimmedUserId = userId.trim();
        if (trimmedUserId) {
          // 三类会话独立计数，旧槽位未记录用户时仍可通过小豹会话还原归属。
          const isEditorAiBucket = sessionId.startsWith(EDITOR_AI_LEASE_PREFIX);
          const userCount =
            this.sqlite
              .prepare<[string, string, string], { cnt: number }>(
                `SELECT COUNT(*) AS cnt
                 FROM active_chat_streams a
                 LEFT JOIN chat_sessions cs ON cs.id = a.session_id
                 WHERE COALESCE(NULLIF(a.user_id, ''), cs.owner_id) = ?
                   AND a.session_id ${isEditorAiBucket ? 'LIKE' : 'NOT LIKE'} ?
                   AND a.session_id ${isFreeChat ? 'LIKE' : 'NOT LIKE'} ?`,
              )
              .get(trimmedUserId, `${EDITOR_AI_LEASE_PREFIX}%`, `${FREE_CHAT_LEASE_PREFIX}%`)?.cnt ?? 0;
          if (userCount >= maxPerUser) {
            return 'user_limit';
          }
        }

        const info = this.sqlite
          .prepare(
            `INSERT OR IGNORE INTO active_chat_streams(session_id, owner_instance_id, user_id, lease_token, work_id, acquired_at, heartbeat_at)
             VALUES(?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(sessionId, this.instanceId, trimmedUserId, leaseToken, workId, nowIso, nowIso);
        return info.changes === 1 ? 'acquired' : 'session_busy';
      })
      .immediate();
  }

  /** 旧槽未写入 work_id 时，从会话还原所属作品。 */
  activeSessionForWork(workId: string): string | null {
    const cutoff = this.getActiveCutoffIso();
    return this.sqlite.prepare<[string, string, string], { session_id: string }>(
      `SELECT a.session_id FROM active_chat_streams a
       JOIN runtime_instances r ON r.id = a.owner_instance_id
       LEFT JOIN chat_sessions cs ON cs.id = a.session_id
       WHERE COALESCE(NULLIF(a.work_id, ''), cs.work_id) = ? AND a.session_id NOT LIKE 'editor-ai:%'
         AND a.session_id NOT LIKE 'free-chat:%'
         AND a.heartbeat_at >= ? AND r.heartbeat_at >= ? LIMIT 1`,
    ).get(workId, cutoff, cutoff)?.session_id ?? null;
  }

  /** 跨进程原子抢占会话流式生成锁（兼容旧调用签名，返回布尔值） */
  tryAcquireChatStream(sessionId: string, userId = ''): boolean {
    return this.tryAcquireChatStreamWithLimits(sessionId, userId) === 'acquired';
  }

  /** 续期本实例持有的会话流锁；区分成功、已失权与临时数据库忙等异常 */
  renewChatStream(sessionId: string, leaseToken?: string): 'ok' | 'lost' | 'transient_error' {
    try {
      const nowIso = new Date().toISOString();
      const info =
        leaseToken !== undefined
          ? this.sqlite
              .prepare(
                `UPDATE active_chat_streams
                 SET heartbeat_at = ?
                 WHERE session_id = ? AND owner_instance_id = ? AND lease_token = ?`,
              )
              .run(nowIso, sessionId, this.instanceId, leaseToken)
          : this.sqlite
              .prepare(
                `UPDATE active_chat_streams
                 SET heartbeat_at = ?
                 WHERE session_id = ? AND owner_instance_id = ?`,
              )
              .run(nowIso, sessionId, this.instanceId);
      return info.changes === 1 ? 'ok' : 'lost';
    } catch {
      return 'transient_error';
    }
  }

  /** 校验本实例当前是否仍持有该会话的流式生成租约（用于工具事务与最终落库事务内防并发覆写） */
  isChatStreamOwned(sessionId: string, leaseToken?: string): boolean {
    const cutoff = this.getActiveCutoffIso();
    const row =
      leaseToken !== undefined
        ? this.sqlite
            .prepare<[string, string, string, string], { session_id: string }>(
              `SELECT session_id
               FROM active_chat_streams
               WHERE session_id = ? AND owner_instance_id = ? AND lease_token = ? AND heartbeat_at >= ?`,
            )
            .get(sessionId, this.instanceId, leaseToken, cutoff)
        : this.sqlite
            .prepare<[string, string, string], { session_id: string }>(
              `SELECT session_id
               FROM active_chat_streams
               WHERE session_id = ? AND owner_instance_id = ? AND heartbeat_at >= ?`,
            )
            .get(sessionId, this.instanceId, cutoff);
    return Boolean(row);
  }

  /** 在当前 SQLite 事务内检查该会话是否存在有效活跃流锁（自动忽略超时或已崩溃实例的陈旧锁） */
  hasActiveChatStreamInTx(sessionId: string): boolean {
    const cutoff = this.getActiveCutoffIso();
    const row = this.sqlite
      .prepare<[string, string, string], { session_id: string }>(
        `SELECT a.session_id
         FROM active_chat_streams a
         JOIN runtime_instances r ON r.id = a.owner_instance_id
         WHERE a.session_id = ? AND a.heartbeat_at >= ? AND r.heartbeat_at >= ?
         LIMIT 1`,
      )
      .get(sessionId, cutoff, cutoff);
    return Boolean(row);
  }

  /** 在线回收已崩溃或超期未续期实例遗留的 running 记忆任务，防止旧槽崩溃后永久占满并发额度 */
  reclaimExpiredMemoryJobs(nowMs = Date.now()): number {
    const cutoff = this.getActiveCutoffIso(nowMs);
    const info = this.sqlite
      .prepare(
        `UPDATE memory_jobs
         SET status = 'pending', owner_instance_id = ''
         WHERE status = 'running'
           AND owner_instance_id != ''
           AND owner_instance_id != ?
           AND owner_instance_id NOT IN (
             SELECT id FROM runtime_instances WHERE heartbeat_at >= ?
           )`,
      )
      .run(this.instanceId, cutoff);
    return info.changes;
  }

  /** 仅当本实例（及可选本轮 leaseToken）仍是持有者时释放会话流锁 */
  releaseChatStream(sessionId: string, leaseToken?: string): void {
    try {
      if (leaseToken !== undefined) {
        this.sqlite
          .prepare(
            `DELETE FROM active_chat_streams
             WHERE session_id = ? AND owner_instance_id = ? AND lease_token = ?`,
          )
          .run(sessionId, this.instanceId, leaseToken);
      } else {
        this.sqlite
          .prepare(
            `DELETE FROM active_chat_streams
             WHERE session_id = ? AND owner_instance_id = ?`,
          )
          .run(sessionId, this.instanceId);
      }
    } catch {
      // 数据库已关闭时忽略
    }
  }

  /** 优雅退出时停止心跳并清理本实例所有租约与未完成占位 */
  stopAndRelease(): void {
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    try {
      this.sqlite
        .transaction(() => {
          this.sqlite
            .prepare(`DELETE FROM active_chat_streams WHERE owner_instance_id = ?`)
            .run(this.instanceId);
          this.sqlite
            .prepare(
              `UPDATE memory_jobs
               SET status = 'pending', owner_instance_id = ''
               WHERE status = 'running' AND owner_instance_id = ?`,
            )
            .run(this.instanceId);
          this.sqlite
            .prepare(`DELETE FROM runtime_instances WHERE id = ?`)
            .run(this.instanceId);
        })
        .immediate();
    } catch {
      // 忽略关闭期间数据库已关闭异常
    }
  }
}
