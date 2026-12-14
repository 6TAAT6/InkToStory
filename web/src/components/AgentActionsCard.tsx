import React, { useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Eye,
  Loader2,
  RotateCcw,
  Trash2,
  XCircle,
} from 'lucide-react';
import type { AgentActionItemDTO, AgentAffectedTargetDTO } from '@luobi/shared';

interface AgentActionsCardProps {
  actions: AgentActionItemDTO[];
  runningTool?: { toolCallId: string; toolName: string; label: string } | null;
  isStreaming?: boolean;
  undoing?: boolean;
  decidingActionId?: string | null;
  onUndo?: () => void;
  onDecideDelete?: (action: AgentActionItemDTO, decision: 'confirm' | 'cancel') => void;
  onNavigateTarget?: (target: AgentAffectedTargetDTO) => void;
}

export const AgentActionsCard = React.memo(function AgentActionsCard({
  actions,
  runningTool,
  isStreaming = false,
  undoing = false,
  decidingActionId = null,
  onUndo,
  onDecideDelete,
  onNavigateTarget,
}: AgentActionsCardProps) {
  const [showReadSteps, setShowReadSteps] = useState(false);

  const {
    readActions,
    writeActions,
    deleteActions,
    failedActions,
    hasUndoableWrites,
    allWritesUndone,
    hasAnyOverwrite,
  } = useMemo(() => {
    const reads: AgentActionItemDTO[] = [];
    const writes: AgentActionItemDTO[] = [];
    const deletes: AgentActionItemDTO[] = [];
    const failed: AgentActionItemDTO[] = [];
    for (const a of actions) {
      if (a.status === 'failed') failed.push(a);
      else if (a.kind === 'read') reads.push(a);
      else if (a.kind === 'delete_request') deletes.push(a);
      else writes.push(a);
    }
    const undoable = writes.some((a) => a.status === 'applied');
    const allUndone = writes.length > 0 && writes.every((a) => a.status === 'undone');
    const overwrite = writes.some((a) => a.hadOverwrite);
    return {
      readActions: reads,
      writeActions: writes,
      deleteActions: deletes,
      failedActions: failed,
      hasUndoableWrites: undoable,
      allWritesUndone: allUndone,
      hasAnyOverwrite: overwrite,
    };
  }, [actions]);

  if (actions.length === 0 && !runningTool) {
    return null;
  }

  return (
    <div className="rounded-xl border border-line bg-subtle/45 overflow-hidden text-[12px]">
      {/* 顶部栏：小豹工作台操作摘要 */}
      <div className="flex items-center justify-between gap-2 px-3 py-2 border-b border-line/70 bg-paper/60">
        <div className="flex items-center gap-1.5 min-w-0">
          {runningTool ? (
            <Loader2 className="w-3.5 h-3.5 text-brand animate-spin shrink-0" />
          ) : writeActions.length === 0 && deleteActions.length === 0 && readActions.length === 0 && failedActions.length > 0 ? (
            <AlertTriangle className="w-3.5 h-3.5 text-amber-500 shrink-0" />
          ) : (
            <CheckCircle2 className="w-3.5 h-3.5 text-emerald-500 shrink-0" />
          )}
          <span className="font-medium text-ink truncate">
            {runningTool
              ? runningTool.label
              : writeActions.length > 0
                ? allWritesUndone
                  ? `已撤销本次 ${writeActions.length} 项工作台修改`
                  : `小豹已直接操作工作台（${writeActions.length} 项写入）`
                : deleteActions.length > 0
                  ? '小豹发起了删除确认请求'
                  : readActions.length > 0
                    ? `小豹已查阅作品资料（${readActions.length} 步）`
                    : '小豹正在调整工作台操作'}
          </span>
        </div>

        {!isStreaming && hasUndoableWrites && onUndo && (
          <button
            type="button"
            disabled={undoing}
            onClick={onUndo}
            className="shrink-0 inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-amber-500/45 bg-amber-500/10 text-amber-700 dark:text-amber-300 hover:bg-amber-500/20 disabled:opacity-50 text-[11px] font-medium transition cursor-pointer"
          >
            {undoing ? (
              <Loader2 className="w-3 h-3 animate-spin" />
            ) : (
              <RotateCcw className="w-3 h-3" />
            )}
            <span>{undoing ? '正在撤销…' : '一键撤销本次修改'}</span>
          </button>
        )}

        {!isStreaming && allWritesUndone && (
          <span className="shrink-0 text-[11px] text-ink-muted px-2 py-0.5 rounded-md bg-subtle">
            已撤销
          </span>
        )}
      </div>

      {/* 写操作明细 */}
      {writeActions.length > 0 && (
        <div className="px-3 py-2 space-y-2">
          {writeActions.map((act) => {
            const isUndone = act.status === 'undone';
            const targets = act.affectedTargets ?? [];
            const visibleTargets = targets.slice(0, 8);
            const hiddenCount = Math.max(0, targets.length - visibleTargets.length);

            return (
              <div
                key={act.id || act.toolCallId}
                className={`space-y-1 ${isUndone ? 'opacity-60' : ''}`}
              >
                <div className="flex items-start gap-1.5 text-ink">
                  <CheckCircle2
                    className={`w-3.5 h-3.5 mt-0.5 shrink-0 ${
                      isUndone ? 'text-ink-muted' : 'text-emerald-500'
                    }`}
                  />
                  <span className={`leading-snug ${isUndone ? 'line-through text-ink-muted' : ''}`}>
                    {act.summary}
                  </span>
                </div>

                {visibleTargets.length > 0 && !isUndone && onNavigateTarget && (
                  <div className="pl-5 flex flex-wrap gap-1">
                    {visibleTargets.map((t, i) => (
                      <button
                        key={`${t.kind}-${t.id ?? i}`}
                        type="button"
                        onClick={() => onNavigateTarget(t)}
                        title={`点击查看「${t.label}」`}
                        className="px-1.5 py-0.5 rounded-md border border-line bg-paper hover:border-brand hover:text-brand text-[11px] text-ink-secondary transition cursor-pointer truncate max-w-[160px]"
                      >
                        {t.label}
                      </button>
                    ))}
                    {hiddenCount > 0 && (
                      <span className="px-1.5 py-0.5 text-[11px] text-ink-muted">
                        等共 {targets.length} 处
                      </span>
                    )}
                  </div>
                )}
              </div>
            );
          })}

          {hasAnyOverwrite && !allWritesUndone && (
            <div className="text-[11px] text-ink-muted pt-0.5">
              修改已有内容前已自动留存快照，随时可点上方「一键撤销本次修改」恢复。
            </div>
          )}
        </div>
      )}

      {/* 待确认 / 已处理删除清单 */}
      {deleteActions.length > 0 && (
        <div className="px-3 py-2 space-y-2 border-t border-line/60">
          {deleteActions.map((act) => {
            const isPending = act.status === 'pending_confirm';
            const isConfirmed = act.status === 'confirmed';
            const isDeciding = decidingActionId === act.id;
            const targets = act.deleteTargets ?? [];

            return (
              <div
                key={act.id || act.toolCallId}
                className={`rounded-lg border p-2.5 space-y-2 ${
                  isPending
                    ? 'border-red-500/40 bg-red-500/5'
                    : 'border-line bg-paper/70'
                }`}
              >
                <div className="flex items-start gap-1.5">
                  {isPending ? (
                    <AlertTriangle className="w-3.5 h-3.5 text-red-500 mt-0.5 shrink-0" />
                  ) : isConfirmed ? (
                    <Trash2 className="w-3.5 h-3.5 text-ink-muted mt-0.5 shrink-0" />
                  ) : (
                    <XCircle className="w-3.5 h-3.5 text-ink-muted mt-0.5 shrink-0" />
                  )}
                  <span
                    className={`font-medium leading-snug ${
                      isPending ? 'text-red-600 dark:text-red-400' : 'text-ink-secondary'
                    }`}
                  >
                    {act.summary}
                  </span>
                </div>

                {targets.length > 0 && (
                  <ul className="space-y-1 pl-5 text-[11.5px] text-ink-secondary">
                    {targets.map((t) => (
                      <li key={`${t.entityType}-${t.entityId}`} className="leading-snug">
                        <span className="font-medium text-ink">「{t.title}」</span>
                        <span className="text-ink-muted">（{t.impactText}）</span>
                        {t.reason && (
                          <span className="text-ink-muted"> — {t.reason}</span>
                        )}
                      </li>
                    ))}
                  </ul>
                )}

                {isPending && onDecideDelete && (
                  <div className="flex items-center justify-end gap-2 pt-1">
                    <button
                      type="button"
                      disabled={isDeciding}
                      onClick={() => onDecideDelete(act, 'cancel')}
                      className="px-2.5 py-1 rounded-lg border border-line-strong bg-paper hover:bg-subtle text-ink-secondary text-[11px] transition cursor-pointer disabled:opacity-50"
                    >
                      取消保留
                    </button>
                    <button
                      type="button"
                      disabled={isDeciding}
                      onClick={() => onDecideDelete(act, 'confirm')}
                      className="px-2.5 py-1 rounded-lg bg-red-600 hover:bg-red-700 text-white text-[11px] font-medium inline-flex items-center gap-1 transition cursor-pointer disabled:opacity-50"
                    >
                      {isDeciding && <Loader2 className="w-3 h-3 animate-spin" />}
                      <span>确认删除</span>
                    </button>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* 只读查阅及调整步骤（默认折叠，保持清爽） */}
      {(readActions.length > 0 || failedActions.length > 0) && (
        <div className="px-3 py-1.5 border-t border-line/60 bg-paper/35">
          <button
            type="button"
            onClick={() => setShowReadSteps((v) => !v)}
            className="text-[11px] text-ink-muted hover:text-ink inline-flex items-center gap-1 cursor-pointer"
          >
            <Eye className="w-3 h-3" />
            <span>
              {readActions.length > 0 && failedActions.length > 0
                ? `查看小豹的 ${readActions.length} 步查阅与 ${failedActions.length} 次调整记录`
                : readActions.length > 0
                  ? `查看小豹的 ${readActions.length} 步查阅过程`
                  : `查看 ${failedActions.length} 次操作校验提示`}
            </span>
            {showReadSteps ? <ChevronUp className="w-3 h-3" /> : <ChevronDown className="w-3 h-3" />}
          </button>
          {showReadSteps && (
            <ul className="mt-1.5 space-y-1 pl-4 text-[11px] text-ink-secondary list-disc">
              {readActions.map((act) => (
                <li key={act.id || act.toolCallId}>{act.summary}</li>
              ))}
              {failedActions.map((act) => (
                <li key={act.id || act.toolCallId} className="text-amber-700 dark:text-amber-300">
                  未执行：{act.summary}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
});
