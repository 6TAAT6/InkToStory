import type React from 'react';
import { createPortal } from 'react-dom';

/**
 * 将全屏弹窗、详情覆盖层与侧边抽屉直接挂载到 document.body，
 * 彻底隔绝页面容器动画、transform、filter、overflow 或层叠上下文对 fixed 定位的干扰。
 */
export function ModalPortal({ children }: { children: React.ReactNode }) {
  if (typeof document === 'undefined') {
    return null;
  }
  return createPortal(children, document.body);
}
