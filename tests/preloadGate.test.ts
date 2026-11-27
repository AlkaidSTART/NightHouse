import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createPreloadGate } from '../src/game/core/preloadGate.ts';

test('preloadGate：任务在时限内完成时立即返回 settled', async () => {
  const gate = createPreloadGate(Promise.resolve('ok'), 5000);
  const outcome = await gate.promise;
  assert.equal(outcome, 'settled');
});

test('preloadGate：任务失败时同样放行（返回 settled），不向外抛未处理异常', async () => {
  const gate = createPreloadGate(Promise.reject(new Error('network error')), 5000);
  const outcome = await gate.promise;
  assert.equal(outcome, 'settled');
});

test('preloadGate：任务超过时限仍未完成时返回 timeout，避免永久卡在载入界面', async () => {
  const never = new Promise<void>(() => {
    // 模拟慢网络下长时间未返回的 GLB 请求
  });
  const gate = createPreloadGate(never, 20);
  const outcome = await gate.promise;
  assert.equal(outcome, 'timeout');
});

test('preloadGate：宿主取消时立即返回 cancelled 且可重复调用', async () => {
  const never = new Promise<void>(() => {
    // 模拟未完成请求
  });
  const gate = createPreloadGate(never, 5000);
  gate.cancel();
  gate.cancel();
  const outcome = await gate.promise;
  assert.equal(outcome, 'cancelled');
});
