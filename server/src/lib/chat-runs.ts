import type Database from 'better-sqlite3';
import { and, eq } from 'drizzle-orm';
import type {
  AgentActionItemDTO,
  AgentWorkChangeScope,
  ChatActiveRunSummaryDTO,
  ChatRunStatus,
  ChatStopStatus,
} from '@luobi/shared';
import type { AppDb } from '../db/index.js';
import { chatRuns } from '../db/schema.js';
import { getAgentActionsBySession, StreamLeaseLostError } from './agent-tools.js';
import { generateId } from './crypto.js';
import type { GracefulDrainController } from './drain.js';
import {
  MAX_CONCURRENT_CHAT_STREAMS_GLOBAL, MAX_CONCURRENT_CHAT_STREAMS_PER_USER,
  type RuntimeLeaseManager,
} from './runtime-lease.js';

export interface ChatRunTimeoutOptions {
  idleTimeoutMs?: number;
  totalTimeoutMs?: number;
}

type Row = typeof chatRuns.$inferSelect;
type RunningTool = { toolCallId: string; toolName: string; label: string };
type RunEvent =
  | { type: 'meta'; userMessageId: string; assistantMessageId: string; modelDisplayName: string;
      contextPreview: string[]; estimatedInputTokens: number }
  | { type: 'text' | 'reasoning'; delta: string }
  | ({ type: 'tool_start' } & RunningTool)
  | { type: 'tool_end'; action: AgentActionItemDTO }
  | { type: 'work_changed'; scopes: AgentWorkChangeScope[]; chapterIds: string[]; entityIds: string[] }
  | { type: 'retry'; message: string; resetReasoning: boolean; attempt: number;
      maxRetries: number; resuming: boolean; delayMs: number }
  | { type: 'tool_fallback' | 'error'; message: string };

const interrupted = '服务重启导致本次创作中断，已完成的工作台修改已保留';
const interruptedPlaceholder = '服务重启导致本次创作中断，已完成的工作台操作已保留，可随时一键撤销。';
const lost = '本次创作已失去执行权限，已完成的工作台修改已保留';
const placeholderText = '小豹正在执行工作台操作…';
const saveError = '保存本轮对话记录失败，请复制保留已生成的正文';
const encoder = new TextEncoder();

interface WorkChangeRecord {
  seq: number;
  scopes: AgentWorkChangeScope[];
  chapterIds: string[];
  entityIds: string[];
}

function safeParseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function snapshot(row: Row, agentActions: AgentActionItemDTO[]) {
  return {
    type: 'snapshot' as const, runId: row.id, workId: row.workId, sessionId: row.sessionId,
    userMessageId: row.userMessageId, assistantMessageId: row.assistantMessageId,
    modelDisplayName: row.modelDisplayName, status: row.status, seq: row.seq,
    reasoningText: row.accReasoning, contentText: row.accText,
    contextPreview: safeParseJson<string[]>(row.contextPreviewJson, []),
    runningTool: row.runningToolJson ? safeParseJson<RunningTool | null>(row.runningToolJson, null) : null,
    retryNotice: row.retryNotice, toolFallbackMessage: row.toolFallbackMessage, agentActions,
    changedScopes: safeParseJson<AgentWorkChangeScope[]>(row.changedScopesJson, []),
    changedChapterIds: safeParseJson<string[]>(row.changedChapterIdsJson, []),
    changedEntityIds: safeParseJson<string[]>(row.changedEntityIdsJson, []),
    errorMessage: row.errorMessage,
  };
}

type Snapshot = ReturnType<typeof snapshot>;
type Subscriber = (event: { type: string } & Record<string, unknown>) => void;

function done(state: Snapshot, saved: boolean) {
  return {
    type: 'done', assistantMessageId: state.assistantMessageId, saved,
    aborted: state.status === 'stopped', hadError: state.status === 'failed',
    errorMessage: state.errorMessage, seq: state.seq,
  };
}

// 跨槽只传累积快照中新增的部分；工作台写入按单调 seq 逐条回放，确保同一章二次补写绝不漏刷。
function tail(
  previous: Snapshot,
  next: Snapshot,
  previousWorkChangeSeq: number,
  nextWorkChanges: WorkChangeRecord[],
  send: Subscriber,
): number {
  const reset = !next.reasoningText.startsWith(previous.reasoningText);
  // 重连后可能在同一轮询周期内已经恢复输出，此时旧推理仍需先清空。
  if (reset || (next.retryNotice && previous.retryNotice !== next.retryNotice)) {
    send({ type: 'retry', message: next.retryNotice ?? '正在重新生成…', resetReasoning: reset });
  }
  if (next.toolFallbackMessage && previous.toolFallbackMessage !== next.toolFallbackMessage) {
    send({ type: 'tool_fallback', message: next.toolFallbackMessage });
  }
  const reasoning = next.reasoningText.slice(reset ? 0 : previous.reasoningText.length);
  if (reasoning) send({ type: 'reasoning', delta: reasoning });
  if (next.runningTool && previous.runningTool?.toolCallId !== next.runningTool.toolCallId) {
    send({ type: 'tool_start', ...next.runningTool });
  }
  const seen = new Set(previous.agentActions.map((a) => a.id));
  for (const action of next.agentActions) {
    if (!seen.has(action.id)) send({ type: 'tool_end', action });
  }
  let maxChangeSeq = previousWorkChangeSeq;
  const freshChanges = nextWorkChanges.filter((item) => item.seq > previousWorkChangeSeq);
  if (freshChanges.length > 0) {
    for (const change of freshChanges) {
      if (change.seq > maxChangeSeq) maxChangeSeq = change.seq;
      if (change.scopes.length > 0) {
        send({
          type: 'work_changed',
          scopes: change.scopes,
          chapterIds: change.chapterIds,
          entityIds: change.entityIds,
        });
      }
    }
  } else {
    // 兼容旧槽未写 work_changes_json 的兜底对比
    const scopes = next.changedScopes.filter((v) => !previous.changedScopes.includes(v));
    const chapterIds = next.changedChapterIds.filter((v) => !previous.changedChapterIds.includes(v));
    const entityIds = next.changedEntityIds.filter((v) => !previous.changedEntityIds.includes(v));
    if (scopes.length || chapterIds.length || entityIds.length) {
      send({
        type: 'work_changed',
        scopes: scopes.length ? scopes : next.changedScopes,
        chapterIds,
        entityIds,
      });
    }
  }
  const text = next.contentText.slice(previous.contentText.length);
  if (text) send({ type: 'text', delta: text });
  if (next.errorMessage && previous.errorMessage !== next.errorMessage) {
    send({ type: 'error', message: next.errorMessage });
  }
  return maxChangeSeq;
}

/** 一个生成任务只有一个执行者。HTTP 连接只拥有自己的订阅，不持有生成信号。 */
class ChatRun {
  readonly state: Snapshot;
  readonly subscribers = new Set<Subscriber>();
  readonly abortController = new AbortController();
  readonly signal = this.abortController.signal;
  private tools = new Map<string, RunningTool>();
  private workChanges: WorkChangeRecord[] = [];
  private leaseTimer?: NodeJS.Timeout;
  private cancelTimer?: NodeJS.Timeout;
  private totalTimer?: NodeJS.Timeout;
  private idleTimer?: NodeJS.Timeout;
  private flushTimer?: NodeJS.Timeout;
  private userStopped = false;
  private leaseLost = false;
  saved = false;
  persist?: (completed: boolean, owned: boolean) => boolean;

  constructor(
    readonly row: Row,
    private readonly sqlite: Database.Database,
    private readonly lease: RuntimeLeaseManager | undefined,
    private readonly timeouts: ChatRunTimeoutOptions,
  ) {
    this.state = snapshot(row, []);
  }

  startTimers() {
    this.leaseTimer = setInterval(() => {
      if (this.lease?.renewChatStream(this.row.sessionId, this.row.leaseToken) === 'lost') {
        this.leaseLost = true;
        this.fail(lost);
      }
    }, 10_000).unref();
    this.cancelTimer = setInterval(() => {
      try {
        this.checkOwnership();
      } catch {
        this.fail('无法核对本轮创作状态，已停止生成');
      }
    }, 1000).unref();
    this.totalTimer = setTimeout(() => this.fail('本轮创作超时，已停止生成'),
      this.timeouts.totalTimeoutMs ?? 7_200_000).unref();
    this.touch();
  }

  touch() {
    if (this.signal.aborted || this.tools.size || this.state.status !== 'running') return;
    if (this.idleTimer) this.idleTimer.refresh();
    else this.idleTimer = setTimeout(() => this.fail('模型长时间未响应，已停止生成'),
      this.timeouts.idleTimeoutMs ?? 180_000).unref();
  }

  stop() {
    this.userStopped = true;
    this.abortController.abort();
  }

  fail(message: string) {
    if (this.signal.aborted || this.state.status !== 'running') return;
    this.emit({ type: 'error', message });
    this.abortController.abort();
  }

  private checkOwnership() {
    const record = this.sqlite.prepare<[string, string, string], { cancel_requested_at: string | null }>(
      `SELECT cancel_requested_at FROM chat_runs
       WHERE id = ? AND owner_instance_id = ? AND lease_token = ? AND status = 'running'`,
    ).get(this.row.id, this.row.ownerInstanceId, this.row.leaseToken);
    if (record?.cancel_requested_at != null) this.stop();
    if (!record || (this.lease && !this.lease.isChatStreamOwned(this.row.sessionId, this.row.leaseToken))) {
      this.leaseLost = true;
      this.fail(lost);
    }
    return !this.leaseLost;
  }

  assertLeaseInTx() {
    if (this.signal.aborted || this.state.status !== 'running' || !this.checkOwnership() || this.userStopped) {
      throw new StreamLeaseLostError();
    }
  }

  emit = (event: RunEvent) => {
    const s = this.state;
    if (s.status !== 'running' || this.signal.aborted) return;
    switch (event.type) {
      case 'text': s.contentText += event.delta; s.retryNotice = null; break;
      case 'reasoning': s.reasoningText += event.delta; s.retryNotice = null; break;
      case 'tool_start': {
        const { toolName, toolCallId, label } = event;
        this.tools.set(toolCallId, { toolName, toolCallId, label });
        s.runningTool = this.tools.get(toolCallId)!;
        s.retryNotice = null;
        clearTimeout(this.idleTimer);
        this.idleTimer = undefined;
        break;
      }
      case 'tool_end':
        this.tools.delete(event.action.toolCallId);
        s.runningTool = [...this.tools.values()].at(-1) ?? null;
        s.agentActions.push(event.action);
        this.touch();
        break;
      case 'work_changed':
        s.changedScopes = [...new Set([...s.changedScopes, ...event.scopes])];
        s.changedChapterIds = [...new Set([...s.changedChapterIds, ...event.chapterIds])];
        s.changedEntityIds = [...new Set([...s.changedEntityIds, ...event.entityIds])];
        this.workChanges.push({
          seq: s.seq + 1,
          scopes: [...event.scopes],
          chapterIds: [...event.chapterIds],
          entityIds: [...event.entityIds],
        });
        break;
      case 'retry':
        s.retryNotice = event.message;
        if (event.resetReasoning) s.reasoningText = '';
        break;
      case 'tool_fallback': s.toolFallbackMessage = event.message; s.reasoningText = ''; break;
      case 'error': s.errorMessage = event.message; break;
    }
    s.seq++;
    if (event.type === 'text' || event.type === 'reasoning') {
      this.flushTimer ??= setTimeout(() => {
        try { this.flushSnapshotToDb(); } catch { this.fail(saveError); }
      }, 400).unref();
    } else if (event.type !== 'error') {
      this.flushSnapshotToDb();
    }
    const frame = { ...event, seq: s.seq, ...(event.type === 'meta' && { runId: s.runId }) };
    for (const send of this.subscribers) send(frame);
  };

  private flushSnapshotToDb() {
    clearTimeout(this.flushTimer);
    this.flushTimer = undefined;
    const s = this.state;
    const now = new Date().toISOString();
    this.sqlite.prepare(
      `UPDATE chat_runs SET acc_reasoning = ?, acc_text = ?, running_tool_json = ?, retry_notice = ?,
         tool_fallback_message = ?, changed_scopes_json = ?, changed_chapter_ids_json = ?,
         changed_entity_ids_json = ?, work_changes_json = ?, seq = ?, updated_at = ?, status = ?, error_message = ?,
         saved = ?, finished_at = ?
       WHERE id = ? AND owner_instance_id = ? AND lease_token = ? AND status = 'running'`,
    ).run(s.reasoningText, s.contentText, s.runningTool ? JSON.stringify(s.runningTool) : null,
      s.retryNotice, s.toolFallbackMessage, JSON.stringify(s.changedScopes),
      JSON.stringify(s.changedChapterIds), JSON.stringify(s.changedEntityIds),
      JSON.stringify(this.workChanges), s.seq, now, s.status,
      s.errorMessage, Number(this.saved), s.status === 'running' ? null : now, s.runId,
      this.row.ownerInstanceId, this.row.leaseToken);
  }

  finish() {
    clearInterval(this.leaseTimer);
    clearInterval(this.cancelTimer);
    clearTimeout(this.totalTimer);
    clearTimeout(this.idleTimer);
    clearTimeout(this.flushTimer);
    const s = this.state;
    const previouslySaved = this.saved;
    try {
      this.sqlite.transaction(() => {
        // 完成与跨槽停止按写事务顺序裁决；一旦失权（!owned）严禁再写入 chat_messages/chat_sessions，避免覆盖新槽撤销后的记录
        const owned = this.checkOwnership();
        s.status = this.userStopped ? 'stopped' : !owned || s.errorMessage ? 'failed' : 'completed';
        s.runningTool = null;
        s.retryNotice = null;
        if (owned && this.persist) {
          this.saved = this.persist(s.status === 'completed', owned);
        } else if (!owned) {
          this.saved = previouslySaved;
        }
        s.seq++;
        if (owned) {
          this.flushSnapshotToDb();
          this.lease?.releaseChatStream(s.sessionId, this.row.leaseToken);
        }
      }).immediate();
    } catch {
      this.saved = previouslySaved;
      s.status = 'failed';
      s.errorMessage = saveError;
      s.seq++;
      for (const send of this.subscribers) send({ type: 'error', message: saveError, seq: s.seq });
      s.seq++;
      try {
        this.flushSnapshotToDb();
      } catch {
        console.error('[小豹] 无法保存任务终态', this.row.id);
      } finally {
        this.lease?.releaseChatStream(s.sessionId, this.row.leaseToken);
      }
    } finally {
      for (const send of this.subscribers) send(done(s, this.saved));
    }
  }
}

export class ChatRunManager {
  private readonly local = new Map<string, ChatRun>();
  private readonly disconnects = new Set<() => void>();

  constructor(
    private readonly db: AppDb,
    private readonly sqlite: Database.Database,
    private readonly lease?: RuntimeLeaseManager,
    private readonly drain?: GracefulDrainController,
    private readonly timeouts: ChatRunTimeoutOptions = {},
  ) {}

  reconcileStaleRuns() {
    const now = Date.now();
    if (this.lease) {
      const cutoff = this.lease.getActiveCutoffIso(now);
      // 复核实例心跳与任务自身租约（session_id + owner_instance_id + lease_token + heartbeat_at），
      // 既回收崩溃槽位，也回收进程存活但任务租约已过期/被替换的孤儿 running 记录，绝不影响新替换的租约。
      const condition = `status = 'running' AND (
        owner_instance_id NOT IN (SELECT id FROM runtime_instances WHERE heartbeat_at >= ?)
        OR NOT EXISTS (
          SELECT 1 FROM active_chat_streams a
          WHERE a.session_id = chat_runs.session_id
            AND a.owner_instance_id = chat_runs.owner_instance_id
            AND a.lease_token = chat_runs.lease_token
            AND a.heartbeat_at >= ?
        )
      )`;
      if (this.sqlite.prepare(`SELECT 1 FROM chat_runs WHERE ${condition} LIMIT 1`).get(cutoff, cutoff)) {
        const iso = new Date(now).toISOString();
        this.sqlite.transaction(() => {
          const staleRuns = this.sqlite.prepare<
            [string, string, string],
            {
              id: string;
              sessionId: string;
              ownerInstanceId: string;
              leaseToken: string;
              assistantMessageId: string;
              accText: string;
              accReasoning: string;
              instanceAlive: number;
            }
          >(
            `SELECT id, session_id AS sessionId, owner_instance_id AS ownerInstanceId,
                    lease_token AS leaseToken, assistant_message_id AS assistantMessageId,
                    acc_text AS accText, acc_reasoning AS accReasoning,
                    EXISTS(SELECT 1 FROM runtime_instances ri WHERE ri.id = chat_runs.owner_instance_id AND ri.heartbeat_at >= ?) AS instanceAlive
             FROM chat_runs WHERE ${condition}`,
          ).all(cutoff, cutoff, cutoff);
          if (staleRuns.length === 0) return;

          const markFailed = this.sqlite.prepare(
            `UPDATE chat_runs
             SET status = 'failed', error_message = ?, finished_at = ?, updated_at = ?,
                 running_tool_json = NULL, retry_notice = NULL, seq = seq + 1
             WHERE id = ? AND status = 'running'`,
          );
          const deleteExpiredLease = this.sqlite.prepare(
            `DELETE FROM active_chat_streams
             WHERE session_id = ? AND owner_instance_id = ? AND lease_token = ? AND heartbeat_at < ?`,
          );
          const updatePlaceholder = this.sqlite.prepare(
            `UPDATE chat_messages
             SET content_text = ?, reasoning_text = CASE WHEN reasoning_text = '' THEN ? ELSE reasoning_text END
             WHERE id = ? AND session_id = ? AND role = 'assistant'
               AND (content_text = '' OR content_text = ?)`,
          );
          const touchSession = this.sqlite.prepare(
            `UPDATE chat_sessions SET updated_at = ? WHERE id = ?`,
          );
          for (const run of staleRuns) {
            const errMsg = run.instanceAlive ? lost : interrupted;
            const upd = markFailed.run(errMsg, iso, iso, run.id);
            if (upd.changes === 0) continue;
            // 清理该任务对应已过期的陈旧租约（按原 ownerInstanceId + leaseToken 精确限定，绝不动替换进来的新租约）
            deleteExpiredLease.run(run.sessionId, run.ownerInstanceId, run.leaseToken, cutoff);
            if (!run.assistantMessageId) continue;
            const settledText = run.accText.trim() ? run.accText : interruptedPlaceholder;
            const info = updatePlaceholder.run(
              settledText,
              run.accReasoning,
              run.assistantMessageId,
              run.sessionId,
              placeholderText,
            );
            if (info.changes > 0) {
              touchSession.run(iso, run.sessionId);
            }
          }
        }).immediate();
      }
    }
    const expired = new Date(now - 86_400_000).toISOString();
    const terminal = "finished_at < ? AND status <> 'running'";
    if (this.sqlite.prepare(`SELECT 1 FROM chat_runs WHERE ${terminal} LIMIT 1`).get(expired)) {
      this.sqlite.prepare(`DELETE FROM chat_runs WHERE ${terminal}`).run(expired);
    }
  }

  lastForWork(workId: string) {
    const row = this.sqlite.prepare<
      [string],
      {
        runId: string;
        sessionId: string;
        status: ChatRunStatus;
        changedScopesJson: string;
        changedChapterIdsJson: string;
        changedEntityIdsJson: string;
      }
    >(
      `SELECT id AS runId, session_id AS sessionId, status,
              changed_scopes_json AS changedScopesJson,
              changed_chapter_ids_json AS changedChapterIdsJson,
              changed_entity_ids_json AS changedEntityIdsJson
       FROM chat_runs
       WHERE work_id = ?
       ORDER BY started_at DESC, rowid DESC
       LIMIT 1`,
    ).get(workId);
    if (!row) return null;
    return {
      runId: row.runId,
      sessionId: row.sessionId,
      status: row.status,
      changedScopes: safeParseJson<AgentWorkChangeScope[]>(row.changedScopesJson, []),
      changedChapterIds: safeParseJson<string[]>(row.changedChapterIdsJson, []),
      changedEntityIds: safeParseJson<string[]>(row.changedEntityIdsJson, []),
    };
  }

  activeForWork(workId: string) {
    return this.sqlite.prepare<[string], ChatActiveRunSummaryDTO>(
      `SELECT id AS runId, work_id AS workId, session_id AS sessionId, mode, status,
         user_message_id AS userMessageId, assistant_message_id AS assistantMessageId,
         model_display_name AS modelDisplayName, started_at AS startedAt, updated_at AS updatedAt
       FROM chat_runs WHERE work_id = ? AND status = 'running'`,
    ).get(workId) ?? null;
  }

  sessionBusy(sessionId: string) {
    return Boolean(this.lease?.hasActiveChatStreamInTx(sessionId) ||
      this.sqlite.prepare(`SELECT 1 FROM chat_runs WHERE session_id = ? AND status = 'running'`).get(sessionId));
  }

  workBusy(workId: string) {
    return Boolean(this.activeForWork(workId) || this.lease?.activeSessionForWork(workId));
  }

  findRequest(sessionId: string, requestId: string) {
    return this.db.select().from(chatRuns).where(and(
      eq(chatRuns.sessionId, sessionId), eq(chatRuns.clientRequestId, requestId),
    )).get();
  }

  /** 事务内复核重复请求、账号和会话，避免两个槽位同时看到未提交的空档。 */
  admit(input: Omit<typeof chatRuns.$inferInsert, 'id'>, writeQuestion: () => void) {
    const { workId, sessionId, ownerId, clientRequestId } = input;
    return this.sqlite.transaction(() => {
      if (!this.sqlite.prepare(
        `SELECT 1 FROM chat_sessions s JOIN users u ON s.owner_id = u.id
         WHERE s.id = ? AND s.work_id = ? AND u.id = ? AND u.status = 'active'`,
      ).get(sessionId, workId, ownerId)) return { kind: 'missing' } as const;
      const duplicate = clientRequestId && this.findRequest(sessionId, clientRequestId);
      if (duplicate) return { kind: 'duplicate', row: duplicate } as const;
      if (this.activeForWork(workId)) return { kind: 'work_busy' } as const;
      const leaseToken = generateId();
      if (this.lease) {
        const kind = this.lease.tryAcquireChatStreamWithLimits(sessionId, ownerId, { leaseToken, workId });
        if (kind !== 'acquired') return { kind };
      } else {
        if (this.local.size >= MAX_CONCURRENT_CHAT_STREAMS_GLOBAL) return { kind: 'global_limit' } as const;
        if ([...this.local.values()].filter((run) => run.row.ownerId === ownerId).length >=
            MAX_CONCURRENT_CHAT_STREAMS_PER_USER) return { kind: 'user_limit' } as const;
      }
      writeQuestion();
      const row = this.db.insert(chatRuns).values({
        ...input, id: generateId(), ownerInstanceId: this.lease?.instanceId ?? '', leaseToken,
      }).returning().get();
      return { kind: 'acquired', row } as const;
    }).immediate();
  }

  start(row: Row, connection: AbortSignal, execute: (run: ChatRun) => Promise<void>) {
    const run = new ChatRun(row, this.sqlite, this.lease, this.timeouts);
    this.local.set(row.id, run);
    this.drain?.trackStreamStart();
    const response = this.subscribe(row, connection, true);
    run.startTimers();
    // 取消无需等待上游迭代器返回。事务中的失权检查须先回滚，再进行收尾。
    run.signal.addEventListener('abort', () => queueMicrotask(() => this.finish(run)), { once: true });
    void execute(run).catch(() => run.fail('小豹生成失败，请稍后重试')).finally(() => this.finish(run));
    return response;
  }

  private finish(run: ChatRun) {
    if (!this.local.delete(run.row.id)) return;
    try {
      run.finish();
    } finally {
      this.drain?.trackStreamEnd();
    }
  }

  streamById(id: string, ownerId: string, signal: AbortSignal) {
    this.reconcileStaleRuns();
    const row = this.readRow(id, ownerId);
    return row ? this.subscribe(row, signal) : null;
  }

  private readRow(id: string, ownerId: string) {
    return this.db.select().from(chatRuns)
      .where(and(eq(chatRuns.id, id), eq(chatRuns.ownerId, ownerId))).get();
  }

  private loadSnapshot(row: Row) {
    const actions = getAgentActionsBySession(this.db, row.sessionId, row.assistantMessageId);
    return snapshot(row, actions.get(row.assistantMessageId) ?? []);
  }

  subscribe(row: Row, signal: AbortSignal, initial = false) {
    let disconnect: () => void;
    const stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        const local = row.status === 'running' ? this.local.get(row.id) : undefined;
        let poll: NodeJS.Timeout | undefined;
        let ping: NodeJS.Timeout | undefined;
        let closed = false;
        const write = (frame: string) => {
          if (closed) return;
          try { controller.enqueue(encoder.encode(frame)); } catch { disconnect(); }
        };
        const send: Subscriber = (event) => {
          write(`data: ${JSON.stringify(event)}\n\n`);
          if (event.type === 'done') disconnect();
        };
        disconnect = () => {
          if (closed) return;
          closed = true;
          clearInterval(poll);
          clearInterval(ping);
          signal.removeEventListener('abort', disconnect);
          local?.subscribers.delete(send);
          this.disconnects.delete(disconnect);
          try { controller.close(); } catch { /* 订阅者已取消读取 */ }
        };
        if (signal.aborted) return disconnect();
        this.disconnects.add(disconnect);
        signal.addEventListener('abort', disconnect, { once: true });
        ping = setInterval(() => write(': ping\n\n'), 10_000).unref();
        if (local) {
          if (!initial) send(local.state);
          local.subscribers.add(send);
          return;
        }
        let previous = this.loadSnapshot(row);
        let previousWorkChangeSeq = safeParseJson<WorkChangeRecord[]>(row.workChangesJson, []).reduce(
          (max, item) => (item.seq > max ? item.seq : max),
          0,
        );
        send(previous);
        if (row.status !== 'running') return send(done(previous, row.saved));
        poll = setInterval(() => {
          try {
            this.reconcileStaleRuns();
            const current = this.readRow(row.id, row.ownerId);
            if (!current) return disconnect();
            const next = this.loadSnapshot(current);
            const nextWorkChanges = safeParseJson<WorkChangeRecord[]>(current.workChangesJson, []);
            previousWorkChangeSeq = tail(previous, next, previousWorkChangeSeq, nextWorkChanges, send);
            previous = next;
            if (next.status !== 'running') send(done(next, current.saved));
          } catch {
            send({ type: 'error', message: '读取后台创作进度失败，请重新连接' });
            disconnect();
          }
        }, 500).unref();
      },
      cancel: () => disconnect(),
    });
    return new Response(stream, {
      headers: {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      },
    });
  }

  requestStopByRunId(runId: string, userId: string) {
    return this.requestStop(userId, { runId });
  }

  requestStopBySessionId(sessionId: string, userId: string, clientRequestId?: string) {
    return this.requestStop(userId, { sessionId, clientRequestId });
  }

  requestStopAllForUser(userId: string) {
    return this.requestStop(userId, {});
  }

  private requestStop(
    userId: string,
    filter: { runId?: string; sessionId?: string; clientRequestId?: string },
  ) {
    this.reconcileStaleRuns();
    return this.sqlite.transaction((): {
      found: boolean;
      runId: string | null;
      stopped: boolean;
      accepted: boolean;
      status: ChatStopStatus;
    } => {
      let where = "status = 'running'";
      const params: string[] = [userId];
      if (filter.runId !== undefined) {
        where = 'id = ?';
        params.push(filter.runId);
      } else if (filter.sessionId !== undefined && filter.clientRequestId) {
        // 按 sessionId + clientRequestId 精确匹配本轮提交，绝不误停同会话别处刚启动的其他任务
        where = 'session_id = ? AND client_request_id = ?';
        params.push(filter.sessionId, filter.clientRequestId);
      } else if (filter.sessionId !== undefined) {
        where = "session_id = ? AND status = 'running'";
        params.push(filter.sessionId);
      }
      const rows = this.sqlite.prepare<string[], { id: string; status: ChatRunStatus }>(
        `SELECT id, status FROM chat_runs WHERE owner_id = ? AND ${where}`,
      ).all(...params);
      const now = new Date().toISOString();
      let stoppedLocal = false;
      let acceptedRemote = false;
      for (const row of rows) {
        if (row.status !== 'running') continue;
        this.sqlite.prepare(
          `UPDATE chat_runs SET cancel_requested_at = ? WHERE id = ? AND status = 'running'
           AND cancel_requested_at IS NULL`,
        ).run(now, row.id);
        const localRun = this.local.get(row.id);
        if (localRun) {
          localRun.stop();
          stoppedLocal = true;
        } else {
          acceptedRemote = true;
        }
      }
      const status: ChatStopStatus = stoppedLocal
        ? 'stopped'
        : acceptedRemote
          ? 'stopping'
          : rows[0]?.status === 'running'
            ? 'stopping'
            : rows[0]?.status ?? 'idle';
      return {
        found: rows.length > 0,
        runId: rows[0]?.id ?? null,
        stopped: stoppedLocal,
        accepted: stoppedLocal || acceptedRemote,
        status,
      };
    }).immediate();
  }

  close() {
    for (const run of this.local.values()) {
      run.fail(interrupted);
      this.finish(run);
    }
    for (const disconnect of this.disconnects) disconnect();
  }
}
