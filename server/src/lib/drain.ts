export interface DrainSnapshot {
  draining: boolean;
  activeRequests: number;
  activeStreams: number;
  activeJobs: number;
}

export interface DrainWaitResult {
  drained: boolean;
  remainingRequests: number;
  remainingStreams: number;
  remainingJobs: number;
}

/**
 * 优雅下线排空控制器：
 * - 追踪进行中的普通请求、小豹 SSE 长流式对话以及已领取的后台记忆提取任务；
 * - 收到停机信号进入 draining 后，/api/health 返回 503 让网关切走新流量，
 *   同时安静等待已开始的保存、交稿、记忆任务与对话流全部完成并落库后再退出进程。
 */
export class GracefulDrainController {
  private draining = false;
  private activeRequests = 0;
  private activeStreams = 0;
  private activeJobs = 0;
  private waiters = new Set<() => void>();

  isDraining(): boolean {
    return this.draining;
  }

  getSnapshot(): DrainSnapshot {
    return {
      draining: this.draining,
      activeRequests: this.activeRequests,
      activeStreams: this.activeStreams,
      activeJobs: this.activeJobs,
    };
  }

  trackRequestStart(): void {
    this.activeRequests += 1;
  }

  trackRequestEnd(): void {
    if (this.activeRequests > 0) {
      this.activeRequests -= 1;
    }
    this.notifyIfIdle();
  }

  trackStreamStart(): void {
    this.activeStreams += 1;
  }

  trackStreamEnd(): void {
    if (this.activeStreams > 0) {
      this.activeStreams -= 1;
    }
    this.notifyIfIdle();
  }

  trackJobStart(): void {
    this.activeJobs += 1;
  }

  trackJobEnd(): void {
    if (this.activeJobs > 0) {
      this.activeJobs -= 1;
    }
    this.notifyIfIdle();
  }

  beginDrain(): void {
    this.draining = true;
    this.notifyIfIdle();
  }

  isIdle(): boolean {
    return this.activeRequests === 0 && this.activeStreams === 0 && this.activeJobs === 0;
  }

  waitUntilDrained(timeoutMs: number): Promise<DrainWaitResult> {
    this.draining = true;
    if (this.isIdle()) {
      return Promise.resolve({
        drained: true,
        remainingRequests: 0,
        remainingStreams: 0,
        remainingJobs: 0,
      });
    }

    return new Promise<DrainWaitResult>((resolve) => {
      let settled = false;
      const done = (drained: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.waiters.delete(onIdle);
        resolve({
          drained,
          remainingRequests: this.activeRequests,
          remainingStreams: this.activeStreams,
          remainingJobs: this.activeJobs,
        });
      };

      const onIdle = () => done(true);
      this.waiters.add(onIdle);

      const safeTimeout = Math.max(50, Math.floor(timeoutMs));
      const timer = setTimeout(() => done(false), safeTimeout);
      timer.unref();
    });
  }

  private notifyIfIdle(): void {
    if (!this.draining || !this.isIdle()) return;
    for (const fn of this.waiters) {
      fn();
    }
    this.waiters.clear();
  }
}
