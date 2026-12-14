import { describe, expect, it } from 'vitest';
import {
  createChatScrollState,
  reduceChatScrollOnContentResize,
  reduceChatScrollOnJumpToAnchor,
  reduceChatScrollOnProgrammaticBottom,
  reduceChatScrollOnResetToBottom,
  reduceChatScrollOnScroll,
  reduceChatScrollOnUserIntentDown,
  reduceChatScrollOnUserIntentUp,
} from './chat-scroll.js';

describe('chat-scroll 状态机', () => {
  it('流式完成后思考卡片折叠/内容变矮触发浏览器夹紧 scrollTop 时，保持默认贴底不误退出', () => {
    let state = createChatScrollState();
    // 流式阶段贴在底部（scrollHeight=3800, clientHeight=600, scrollTop=3200）
    state = reduceChatScrollOnProgrammaticBottom(state, {
      scrollTop: 3200,
      scrollHeight: 3800,
      clientHeight: 600,
    });
    expect(state.stickToBottom).toBe(true);

    // 思考过程折叠或临时节点高度缩水 200px，浏览器自动把 scrollTop 夹紧到 3000 并触发 scroll
    state = reduceChatScrollOnScroll(state, {
      scrollTop: 3000,
      scrollHeight: 3600,
      clientHeight: 600,
    });
    expect(state.stickToBottom).toBe(true);
    expect(state.showJumpToBottom).toBe(false);

    // 即使极端缩水 1800px（例如旧版高度骤降回提问处再重新加载），只要仍在底端就不误杀贴底
    state = reduceChatScrollOnScroll(state, {
      scrollTop: 1400,
      scrollHeight: 2000,
      clientHeight: 600,
    });
    expect(state.stickToBottom).toBe(true);
    expect(state.showJumpToBottom).toBe(false);
  });

  it('流式输出或工具卡片突然撑高 200px 时，程序滚底前触发的 scroll 事件不误关贴底', () => {
    let state = createChatScrollState();
    state = reduceChatScrollOnProgrammaticBottom(state, {
      scrollTop: 1400,
      scrollHeight: 2000,
      clientHeight: 600,
    });

    // DOM 瞬间长高 200px，上一帧程序滚底排队的 scroll 事件执行时 scrollTop 仍为 1400
    state = reduceChatScrollOnScroll(state, {
      scrollTop: 1400,
      scrollHeight: 2200,
      clientHeight: 600,
    });
    expect(state.stickToBottom).toBe(true);
    expect(state.showJumpToBottom).toBe(false);
  });

  it('用户用滚轮或触屏向上翻看历史时立刻解除贴底，后续内容增长与完成均不打断用户', () => {
    let state = createChatScrollState();
    state = reduceChatScrollOnProgrammaticBottom(state, {
      scrollTop: 1400,
      scrollHeight: 2000,
      clientHeight: 600,
    });

    // 用户刚向上滚了一下（此时距底 10px，不急着闪出悬浮按钮，但立刻停止自动跟滚）
    state = reduceChatScrollOnUserIntentUp(state, {
      scrollTop: 1390,
      scrollHeight: 2000,
      clientHeight: 600,
    });
    expect(state.stickToBottom).toBe(false);
    expect(state.showJumpToBottom).toBe(false);

    // 紧接着浏览器派发了这次小幅上滚的 scroll 事件（距底 12px），不应重新吸回贴底
    state = reduceChatScrollOnScroll(state, {
      scrollTop: 1388,
      scrollHeight: 2000,
      clientHeight: 600,
    });
    expect(state.stickToBottom).toBe(false);

    // 小豹继续流式输出并完成，高度增加 600px，ResizeObserver 通知但不拉回，此时应显示「回到底部」按钮
    state = reduceChatScrollOnContentResize(state, {
      scrollTop: 1388,
      scrollHeight: 2600,
      clientHeight: 600,
    });
    expect(state.stickToBottom).toBe(false);
    expect(state.showJumpToBottom).toBe(true);
  });

  it('用户拖动滚动条或键盘上翻离开底部超过阈值后，解除贴底并显示回到底部按钮', () => {
    let state = createChatScrollState();
    state = reduceChatScrollOnProgrammaticBottom(state, {
      scrollTop: 1400,
      scrollHeight: 2000,
      clientHeight: 600,
    });

    state = reduceChatScrollOnScroll(state, {
      scrollTop: 1100,
      scrollHeight: 2000,
      clientHeight: 600,
    });
    expect(state.stickToBottom).toBe(false);
    expect(state.showJumpToBottom).toBe(true);
  });

  it('用户按住滚动条滑块停在原地而内容继续增高时，不抢回滚动条', () => {
    let state = createChatScrollState();
    state = reduceChatScrollOnProgrammaticBottom(state, {
      scrollTop: 1400,
      scrollHeight: 2000,
      clientHeight: 600,
    });

    state = reduceChatScrollOnScroll(
      state,
      {
        scrollTop: 1400,
        scrollHeight: 2080,
        clientHeight: 600,
      },
      { isDraggingScrollbar: true },
    );
    expect(state.stickToBottom).toBe(false);
    expect(state.showJumpToBottom).toBe(true);
  });

  it('用户看完上面历史后自己向下滚回底部，自动恢复贴底跟随', () => {
    let state = createChatScrollState();
    state = reduceChatScrollOnProgrammaticBottom(state, {
      scrollTop: 1400,
      scrollHeight: 2000,
      clientHeight: 600,
    });
    state = reduceChatScrollOnScroll(state, {
      scrollTop: 800,
      scrollHeight: 2000,
      clientHeight: 600,
    });
    expect(state.stickToBottom).toBe(false);

    // 向下滚到离底 100px：仍不恢复贴底
    state = reduceChatScrollOnScroll(state, {
      scrollTop: 1300,
      scrollHeight: 2000,
      clientHeight: 600,
    });
    expect(state.stickToBottom).toBe(false);
    expect(state.showJumpToBottom).toBe(true);

    // 继续向下滚到离底 10px（<= 24px）：恢复贴底并隐藏悬浮按钮
    state = reduceChatScrollOnScroll(state, {
      scrollTop: 1390,
      scrollHeight: 2000,
      clientHeight: 600,
    });
    expect(state.stickToBottom).toBe(true);
    expect(state.showJumpToBottom).toBe(false);
  });

  it('未贴底但在底端再次向下滚轮时可恢复贴底跟随', () => {
    let state = createChatScrollState();
    state = reduceChatScrollOnProgrammaticBottom(state, {
      scrollTop: 1400,
      scrollHeight: 2000,
      clientHeight: 600,
    });
    state = reduceChatScrollOnUserIntentUp(state, {
      scrollTop: 1390,
      scrollHeight: 2000,
      clientHeight: 600,
    });
    expect(state.stickToBottom).toBe(false);

    state = reduceChatScrollOnUserIntentDown(state, {
      scrollTop: 1390,
      scrollHeight: 2000,
      clientHeight: 600,
    });
    expect(state.stickToBottom).toBe(true);
    expect(state.showJumpToBottom).toBe(false);
  });

  it('侧栏收起 display:none（clientHeight=0）时完全忽略，不污染贴底状态与阅读位置', () => {
    let state = createChatScrollState();
    state = reduceChatScrollOnProgrammaticBottom(state, {
      scrollTop: 1400,
      scrollHeight: 2000,
      clientHeight: 600,
    });
    // 用户先上翻到 900
    state = reduceChatScrollOnScroll(state, {
      scrollTop: 900,
      scrollHeight: 2000,
      clientHeight: 600,
    });
    expect(state.stickToBottom).toBe(false);
    expect(state.lastScrollTop).toBe(900);

    // 侧栏被隐藏，浏览器报告全 0
    const afterHidden = reduceChatScrollOnScroll(state, {
      scrollTop: 0,
      scrollHeight: 0,
      clientHeight: 0,
    });
    expect(afterHidden).toEqual(state);
  });

  it('点击左侧锚点跳往上方某轮时立即解除贴底，平滑滚动初始帧不误吸回底部', () => {
    let state = createChatScrollState();
    state = reduceChatScrollOnProgrammaticBottom(state, {
      scrollTop: 1400,
      scrollHeight: 2000,
      clientHeight: 600,
    });
    state = reduceChatScrollOnJumpToAnchor(state, 500, {
      scrollTop: 1400,
      scrollHeight: 2000,
      clientHeight: 600,
    });
    expect(state.stickToBottom).toBe(false);
    expect(state.showJumpToBottom).toBe(true);

    // 平滑滚动第 1 帧仅向上移动 10px，距底仅 10px，因方向向上绝不恢复贴底
    state = reduceChatScrollOnScroll(state, {
      scrollTop: 1390,
      scrollHeight: 2000,
      clientHeight: 600,
    });
    expect(state.stickToBottom).toBe(false);
  });

  it('内容不足一屏时向上滚轮不会误关贴底', () => {
    let state = createChatScrollState();
    state = reduceChatScrollOnUserIntentUp(state, {
      scrollTop: 0,
      scrollHeight: 420,
      clientHeight: 600,
    });
    expect(state.stickToBottom).toBe(true);
    expect(state.showJumpToBottom).toBe(false);
  });

  it('发送新消息或切换会话重置贴底状态', () => {
    let state = createChatScrollState();
    state = reduceChatScrollOnProgrammaticBottom(state, {
      scrollTop: 1400,
      scrollHeight: 2000,
      clientHeight: 600,
    });
    state = reduceChatScrollOnScroll(state, {
      scrollTop: 400,
      scrollHeight: 2000,
      clientHeight: 600,
    });
    expect(state.stickToBottom).toBe(false);

    state = reduceChatScrollOnResetToBottom(state);
    expect(state.stickToBottom).toBe(true);
    expect(state.showJumpToBottom).toBe(false);
  });
});
