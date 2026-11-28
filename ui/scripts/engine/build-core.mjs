/**
 * scripts/engine/build-core.mjs —— 把 src/engine-core 打成 Node 可跑的 engine-runtime/core.mjs
 *
 * 【为什么这里要打包而不是让 Node 直接 import .ts】
 *   页面走 vite（TS 由 vite 编译），引擎走 node（不认 .ts）。若为了引擎再抄一份 JS，
 *   就变成两个真源 —— 正是卡103 方案 §2 的 I2 要防的。esbuild 是 vite 自带的依赖，
 *   用它把**同一份 TS** 打成一个 .mjs，两边就跑同一套实现。
 *
 * 【产物】engine-runtime/core.mjs（不进 git，随构建生成；.gitignore 已登记）
 *
 * 跑法：node scripts/engine/build-core.mjs [--force]
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

function loadEsbuild() {
  const req = createRequire(import.meta.url);
  try {
    return req('esbuild');
  } catch {
    const vitePkg = req.resolve('vite/package.json');
    return createRequire(vitePkg)('esbuild');
  }
}

const esbuild = loadEsbuild();

const ROOT = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
const ENTRY = path.join(ROOT, 'src', 'engine-core', 'index.ts');
const OUT_DIR = path.join(ROOT, 'engine-runtime');
const OUT = path.join(OUT_DIR, 'core.mjs');

export async function buildCore({ quiet = false } = {}) {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const t0 = Date.now();
  await esbuild.build({
    entryPoints: [ENTRY],
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node18',
    outfile: OUT,
    logLevel: 'silent',
    /* 纯计算，不需要 sourcemap；产物要进心跳的体积统计，越小越好 */
    minify: false,
    legalComments: 'none',
    banner: {
      js: '/* 生成物 · 勿手改 · scripts/engine/build-core.mjs 由 src/engine-core/index.ts 打包 */'
    }
  });
  const st = fs.statSync(OUT);
  const meta = { at: new Date().toISOString(), ms: Date.now() - t0, bytes: st.size, md5: null };
  const { createHash } = await import('node:crypto');
  meta.md5 = createHash('md5').update(fs.readFileSync(OUT)).digest('hex');
  fs.writeFileSync(path.join(OUT_DIR, 'core.meta.json'), JSON.stringify(meta, null, 1) + '\n', 'utf8');
  if (!quiet) console.log('✓ core.mjs ' + (st.size / 1024).toFixed(0) + 'KB · ' + meta.md5.slice(0, 8) + ' · ' + meta.ms + 'ms');
  return meta;
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (invokedDirectly) {
  buildCore().catch((e) => {
    console.error('✗ 打包失败：' + (e && e.message ? e.message : e));
    process.exit(1);
  });
}
