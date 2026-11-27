export type PreloadGateOutcome = 'settled' | 'timeout' | 'cancelled';

export interface PreloadGate {
  readonly promise: Promise<PreloadGateOutcome>;
  cancel(): void;
}

/**
 * 为启动阶段的大体积资源预加载加上上限时间：
 * - 资源在时限内加载完成（或失败兜底）时立即放行；
 * - 超过时限时放行进入场景，避免慢网络或 CDN 拥塞把玩家永久卡在「场景载入中…」；
 * - 宿主销毁时通过 `cancel()` 清理定时器，避免泄漏。
 */
export function createPreloadGate(
  task: Promise<unknown>,
  timeoutMs: number,
): PreloadGate {
  let settled = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let finishRef: ((outcome: PreloadGateOutcome) => void) | null = null;

  const promise = new Promise<PreloadGateOutcome>((resolve) => {
    const finish = (outcome: PreloadGateOutcome): void => {
      if (settled) {
        return;
      }
      settled = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      resolve(outcome);
    };

    finishRef = finish;

    const boundedMs = Math.max(0, timeoutMs);
    timer = setTimeout(() => {
      finish('timeout');
    }, boundedMs);

    void task.then(
      () => finish('settled'),
      () => finish('settled'),
    );
  });

  return {
    promise,
    cancel(): void {
      finishRef?.('cancelled');
    },
  };
}
