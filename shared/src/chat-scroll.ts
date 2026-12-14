/**
 * 小豹对话消息流滚动跟随状态机（纯逻辑，零 DOM 依赖）：
 * - 默认贴底：流式输出、工具卡片展开、回复完成切换持久化节点后均保持停在最下面；
 * - 绝不误关贴底：内容变矮被浏览器夹紧 scrollTop（仍在底端）或新内容突然长高时，不误判为用户上翻；
 * - 绝不打断用户：一旦用户主动上翻看历史（滚轮、触屏、拖滚动条、点左侧锚点），在用户主动回到底部或发起新一轮对话前绝不拉回。
 */

export const CHAT_SCROLL_JUMP_THRESHOLD = 48;
export const CHAT_SCROLL_RE_STICK_THRESHOLD = 24;
export const CHAT_SCROLL_UNSTICK_MIN_DISTANCE = 16;

export interface ChatScrollMetrics {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
}

export interface ChatScrollState {
  stickToBottom: boolean;
  showJumpToBottom: boolean;
  lastScrollTop: number;
  lastScrollHeight: number;
  lastClientHeight: number;
}

export function createChatScrollState(): ChatScrollState {
  return {
    stickToBottom: true,
    showJumpToBottom: false,
    lastScrollTop: 0,
    lastScrollHeight: 0,
    lastClientHeight: 0,
  };
}

export function getDistanceFromBottom(metrics: ChatScrollMetrics): number {
  return Math.max(0, metrics.scrollHeight - metrics.scrollTop - metrics.clientHeight);
}

/** 切换会话、发起新对话或点击「回到底部」时重置为贴底跟随 */
export function reduceChatScrollOnResetToBottom(state: ChatScrollState): ChatScrollState {
  return {
    ...state,
    stickToBottom: true,
    showJumpToBottom: false,
  };
}

/** 程序主动滚到底部后同步最新几何基线 */
export function reduceChatScrollOnProgrammaticBottom(
  state: ChatScrollState,
  metricsAfterScroll: ChatScrollMetrics,
): ChatScrollState {
  if (metricsAfterScroll.clientHeight <= 0) return state;
  return {
    stickToBottom: true,
    showJumpToBottom: false,
    lastScrollTop: metricsAfterScroll.scrollTop,
    lastScrollHeight: metricsAfterScroll.scrollHeight,
    lastClientHeight: metricsAfterScroll.clientHeight,
  };
}

/**
 * 响应容器原生 scroll 事件：
 * - 侧栏隐藏（clientHeight <= 0）直接忽略，避免 display:none 将 scrollTop 归零污染状态；
 * - 贴底态仅在「scrollTop 真实减小且离底超过阈值」（或拖拽滚动条离开底部）时解除贴底；
 *   内容折叠/替换变矮导致浏览器自动夹紧 scrollTop 时 distanceFromBottom 接近 0，不解除贴底；
 *   新内容快速增高导致 distanceFromBottom 瞬间变大但 scrollTop 未减小时，也不解除贴底；
 * - 自由浏览态仅在「用户主动向下滚至距底 <= 24px」时恢复贴底。
 */
export function reduceChatScrollOnScroll(
  state: ChatScrollState,
  metrics: ChatScrollMetrics,
  options?: { isDraggingScrollbar?: boolean },
): ChatScrollState {
  if (metrics.clientHeight <= 0) return state;

  const distanceFromBottom = getDistanceFromBottom(metrics);
  const deltaTop = metrics.scrollTop - state.lastScrollTop;
  const scrolledUp = deltaTop < -2;
  const scrolledDown = deltaTop > 1;
  const isDraggingScrollbar = Boolean(options?.isDraggingScrollbar);

  let nextStick = state.stickToBottom;
  let nextShowJump = state.showJumpToBottom;

  if (state.stickToBottom) {
    const userMovedAwayFromBottom =
      (scrolledUp || isDraggingScrollbar) &&
      distanceFromBottom > CHAT_SCROLL_UNSTICK_MIN_DISTANCE;
    if (userMovedAwayFromBottom) {
      nextStick = false;
      nextShowJump = distanceFromBottom > CHAT_SCROLL_JUMP_THRESHOLD;
    } else {
      nextStick = true;
      nextShowJump = false;
    }
  } else {
    if (scrolledDown && distanceFromBottom <= CHAT_SCROLL_RE_STICK_THRESHOLD) {
      nextStick = true;
      nextShowJump = false;
    } else {
      nextStick = false;
      nextShowJump = distanceFromBottom > CHAT_SCROLL_JUMP_THRESHOLD;
    }
  }

  return {
    stickToBottom: nextStick,
    showJumpToBottom: nextShowJump,
    lastScrollTop: metrics.scrollTop,
    lastScrollHeight: metrics.scrollHeight,
    lastClientHeight: metrics.clientHeight,
  };
}

/** 用户明确做出向上查看手势（向上滚轮 / 触屏向下划看历史 / PageUp / ArrowUp / Home） */
export function reduceChatScrollOnUserIntentUp(
  state: ChatScrollState,
  metrics: ChatScrollMetrics,
): ChatScrollState {
  if (metrics.clientHeight <= 0) return state;
  const hasOverflow = metrics.scrollHeight > metrics.clientHeight + 2;
  if (!hasOverflow && metrics.scrollTop <= 0) {
    return state;
  }
  const distanceFromBottom = getDistanceFromBottom(metrics);
  return {
    stickToBottom: false,
    showJumpToBottom: distanceFromBottom > CHAT_SCROLL_JUMP_THRESHOLD,
    lastScrollTop: metrics.scrollTop,
    lastScrollHeight: metrics.scrollHeight,
    lastClientHeight: metrics.clientHeight,
  };
}

/** 用户明确向下滚动且已位于底部附近时，恢复自动贴底（兼容已贴底无法再触发 scroll 位移的情形） */
export function reduceChatScrollOnUserIntentDown(
  state: ChatScrollState,
  metrics: ChatScrollMetrics,
): ChatScrollState {
  if (metrics.clientHeight <= 0 || state.stickToBottom) return state;
  const distanceFromBottom = getDistanceFromBottom(metrics);
  if (distanceFromBottom <= CHAT_SCROLL_RE_STICK_THRESHOLD) {
    return {
      stickToBottom: true,
      showJumpToBottom: false,
      lastScrollTop: metrics.scrollTop,
      lastScrollHeight: metrics.scrollHeight,
      lastClientHeight: metrics.clientHeight,
    };
  }
  return state;
}

/** 点击左侧对话锚点跳转到指定提问轮次：立即退出贴底跟随 */
export function reduceChatScrollOnJumpToAnchor(
  state: ChatScrollState,
  targetScrollTop: number,
  metrics: ChatScrollMetrics,
): ChatScrollState {
  if (metrics.clientHeight <= 0) {
    return { ...state, stickToBottom: false };
  }
  const expectedDistance = Math.max(0, metrics.scrollHeight - targetScrollTop - metrics.clientHeight);
  return {
    stickToBottom: false,
    showJumpToBottom: expectedDistance > CHAT_SCROLL_JUMP_THRESHOLD,
    lastScrollTop: metrics.scrollTop,
    lastScrollHeight: metrics.scrollHeight,
    lastClientHeight: metrics.clientHeight,
  };
}

/**
 * 容器或内容尺寸变化（ResizeObserver）：
 * - 若当前自由浏览（未贴底），绝不强行拉回底部，仅更新「回到底部」悬浮按钮显隐与几何基线；
 * - 若当前处于贴底态，保持 stickToBottom=true，由调用方负责立即贴底。
 */
export function reduceChatScrollOnContentResize(
  state: ChatScrollState,
  metrics: ChatScrollMetrics,
): ChatScrollState {
  if (metrics.clientHeight <= 0) return state;
  if (state.stickToBottom) {
    return state;
  }
  const distanceFromBottom = getDistanceFromBottom(metrics);
  return {
    stickToBottom: false,
    showJumpToBottom: distanceFromBottom > CHAT_SCROLL_JUMP_THRESHOLD,
    lastScrollTop: metrics.scrollTop,
    lastScrollHeight: metrics.scrollHeight,
    lastClientHeight: metrics.clientHeight,
  };
}
