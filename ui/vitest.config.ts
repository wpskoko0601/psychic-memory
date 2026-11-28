import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';

/* 前端单元测试配置（卡127）
   - 只测「纯函数管道」：技术指标计算 / K线 option 组装。
     不测 React 渲染、不联网、不读 localStorage —— 那些由 probe-screen.mjs 在真浏览器里判。
   - environment 固定 node：indicators.ts 是纯数学；KlineChart 里的 brandColor 有 try/catch，
     node 下读不到 document 会退回品牌正色，不影响断言。
   - 测试文件与被测模块同目录（src 内），tsc --noEmit 一并覆盖类型。 */
export default defineConfig({
  plugins: [react()],
  /* 缓存目录指回仓内 + 关掉模块缓存：默认会写 os.tmpdir()/…/ssr/…，
     本机沙箱对该路径的写偶发 EPERM（node-brokered-fs-shim 拦截），
     表现为「只跑了一个测试文件 + Unhandled Error」，看着像测试挂了其实是环境。 */
  cacheDir: '_cache/vitest',
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts', 'src/**/*.test.tsx'],
    cache: false,
    /* 单进程串行：本机沙箱的 fs shim 在并发写 SSR 缓存时偶发 EPERM（见上），
       串行后写操作不再抢同一路径。测试总数不到 60 条，串行代价可忽略。 */
    isolate: false,
    fileParallelism: false,
    pool: 'forks',
    poolOptions: { forks: { singleFork: true } },
    watch: false,
    reporters: 'default'
  }
});
