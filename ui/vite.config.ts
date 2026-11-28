import fs from 'node:fs';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

/** 版本号从 `ui/VERSION` 读（唯一真源，见 scripts/lib/fingerprint.mjs 文件头）。
 *  为什么页脚要显示版本号：出问题第一句话是「你那是哪一版」——
 *  没有版本号就只能比 md5 或翻备份目录，回退也无从谈起（2026-10-26 用户要求）。 */
const APP_VERSION = (() => {
  try {
    const v = fs.readFileSync(new URL('./VERSION', import.meta.url), 'utf8').trim().split(/\s+/)[0];
    return /^\d+\.\d+\.\d+$/.test(v) ? v : '0.0.0';
  } catch {
    return '0.0.0';
  }
})();

// 单页应用配置：base 使用相对路径，构建产物可直接以 file:// 打开
export default defineConfig(({ command }) => {
  // P1-3（2026-10-23）：__BUILD_TS__ 占位符此前只有单文件 inline.mjs 替换，
  // vite 壳产物（assets/*.js）和 dev 模式页脚都留着字面占位符。
  // 用插件在 transform（dev/build 的源码阶段）与 generateBundle（兜底）双处替换。
  // 格式与 inline.mjs 约定一致（2026-10-10 用户拍板中文年月日），
  // probe-artifact 的 D 判据认「构建 2026年10月23日」这种连续文本。
  const p = (n: number) => String(n).padStart(2, '0');
  const d = new Date(Date.now() + 8 * 3600_000);
  const stamp = `${d.getUTCFullYear()}年${d.getUTCMonth() + 1}月${d.getUTCDate()}日 ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
  /** 两个占位符一起换：版本号与构建戳总是一起出现在页脚（`v1.1.0 · 构建 …`），
   *  分两处换必然有一处漏 —— 漏了页脚就显示字面量 `__APP_VERSION__`。 */
  const subst = (s: string) => s.split('__BUILD_TS__').join(stamp).split('__APP_VERSION__').join(APP_VERSION);
  const buildStampPlugin = {
    name: 'build-stamp',
    transform(code: string, id: string) {
      if (id.includes('node_modules') || !/\.[tj]sx?$/.test(id)) return null;
      if (!code.includes('__BUILD_TS__') && !code.includes('__APP_VERSION__')) return null;
      return { code: subst(code), map: null };
    },
    generateBundle(_opts: unknown, bundle: Record<string, any>) {
      for (const f of Object.values(bundle)) {
        if (f.type === 'chunk' && (f.code.includes('__BUILD_TS__') || f.code.includes('__APP_VERSION__'))) {
          f.code = subst(f.code);
        } else if (f.type === 'asset' && typeof f.source === 'string' &&
          (f.source.includes('__BUILD_TS__') || f.source.includes('__APP_VERSION__'))) {
          f.source = subst(f.source);
        }
      }
    }
  };
  return {
    base: './',
    plugins: [react(), buildStampPlugin],
    server: {
      host: '0.0.0.0',
      port: 3000,
      proxy: {
        // 开发环境可选的反代通道（部分网络下直连被拦截时启用）
        '/em': {
          target: 'https://push2.eastmoney.com',
          changeOrigin: true,
          rewrite: (q) => q.replace(/^\/em/, '')
        },
        '/emhis': {
          target: 'https://push2his.eastmoney.com',
          changeOrigin: true,
          rewrite: (q) => q.replace(/^\/emhis/, '')
        },
        '/tx': {
          target: 'https://web.ifzq.gtimg.cn',
          changeOrigin: true,
          rewrite: (q) => q.replace(/^\/tx/, '')
        }
      }
    },
    build: {
      outDir: 'dist',
      emptyOutDir: false, // dist 内单文件版可能被浏览器占用导致清空失败，改为覆盖写入
      chunkSizeWarningLimit: 1200,
      rollupOptions: {
        output: {
          manualChunks(id) {
            if (id.includes('node_modules/echarts') || id.includes('node_modules/zrender')) {
              return 'vendor-echarts';
            }
            if (id.includes('node_modules/react-dom') || id.includes('node_modules/react/')) {
              return 'vendor-react';
            }
            if (id.includes('/src/data/stockList') || id.includes('/src/data/industryMap')) {
              return 'market-dict';
            }
          }
        }
      }
    }
  };
});
