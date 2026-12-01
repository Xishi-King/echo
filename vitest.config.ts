import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    // Windows 上读取完整知识库和初始化服务较慢，限制并行避免争抢磁盘导致假超时。
    maxWorkers: 2,
    testTimeout: 20_000,
    hookTimeout: 20_000,
    coverage: {
      reporter: ['text', 'html'],
    },
  },
});
