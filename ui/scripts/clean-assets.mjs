/**
 * 构建前清理 dist/assets
 *
 * 背景：vite.config.ts 里 emptyOutDir=false（原意是防止误删正被浏览器占用的单文件版），
 * 副作用是每次构建都会往 dist/assets 追加一份新产物（每个约 1.1MB）且永不回收，
 * 从 09-11 到 09-23 已堆积上百份、几十 MB，备份快照也跟着虚胖。
 *
 * 这里只清 dist/assets 子目录，不碰 dist 下的单文件版（避免占用报错），
 * 兼顾「不误删单文件版」与「不留垃圾」。
 * 删除失败（文件被占用）时不阻塞构建，只告警。
 *
 * 用法：node scripts/clean-assets.mjs（已挂在 npm run build 前面）
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const target = path.resolve(__dirname, '..', 'dist', 'assets');

if (!fs.existsSync(target)) {
  console.log('[clean] dist/assets 不存在，跳过');
} else {
  try {
    fs.rmSync(target, { recursive: true, force: true });
    console.log('[clean] 已清空 ' + target);
  } catch (e) {
    console.warn('[clean] 清空失败（可能被占用），继续构建：' + e.message);
  }
}
