import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    // 4.6+ 的 DB integration tests 共用 chat_backend_test，串行运行避免清理竞争
    fileParallelism: false,
    // DB integration tests 经 SSH 隧道访问 VPS 上的 chat_backend_test，单次查询 ~400ms，
    // 默认 5s 超时不足；放大到 60s（非 DB 测试均在毫秒级完成，不受影响）。
    testTimeout: 60_000,
    hookTimeout: 60_000,
    // 隧道链路易抖动（间歇断连 ~10s），DB 测试重试 2 次骑过瞬时网络故障；
    // 真实断言失败会照常报错（重试不吞逻辑错误）。
    retry: 2,
  },
});
