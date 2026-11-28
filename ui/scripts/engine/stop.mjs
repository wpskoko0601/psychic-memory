/**
 * scripts/engine/stop.mjs —— 引擎"可杀"（卡103 补丁⑤）
 *
 * 默认优雅停：写 `engine-data/stop_request`，调度器在下一轮（≤5s）自己退出并释放锁。
 * `--force`：连优雅都等不了时才 kill（锁/心跳文件由下次启动接管）。
 *
 * 跑法：node scripts/engine/stop.mjs [--force]
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
const DATA = path.join(ROOT, 'engine-data');
const FORCE = process.argv.includes('--force');

const lock = path.join(DATA, 'engine.lock');
const hbFile = path.join(DATA, 'heartbeat.json');
const pid = fs.existsSync(lock) ? Number(fs.readFileSync(lock, 'utf8').trim()) : 0;

if (!pid) {
  console.log('没有引擎在跑（无 engine.lock）');
  process.exit(0);
}

if (FORCE) {
  try {
    process.kill(pid, 'SIGTERM');
    console.log('已向 pid ' + pid + ' 发 SIGTERM');
  } catch (e) {
    console.log('kill 失败：' + e.message);
  }
  setTimeout(() => {
    try { fs.unlinkSync(lock); } catch { /* */ }
    console.log('锁已清（强杀路径）');
  }, 800);
} else {
  fs.mkdirSync(DATA, { recursive: true });
  fs.writeFileSync(path.join(DATA, 'stop_request'), new Date().toISOString(), 'utf8');
  console.log('已写 stop_request，pid ' + pid + ' 会在下一轮（≤5s）优雅退出');
  /* 等它自己走，最多 8 秒；走不掉就如实说，不偷偷 force */
  const t0 = Date.now();
  const timer = setInterval(() => {
    if (!fs.existsSync(lock)) {
      clearInterval(timer);
      console.log('✓ 引擎已退出，锁已释放');
    } else if (Date.now() - t0 > 8000) {
      clearInterval(timer);
      console.log('⚠️ 8 秒内没退出（可能在跑长任务）—— 还停不下来再用 --force');
      if (fs.existsSync(hbFile)) {
        const hb = JSON.parse(fs.readFileSync(hbFile, 'utf8'));
        console.log('   最后心跳 ' + hb.at + '（' + Math.round((Date.now() - Date.parse(hb.at)) / 1000) + 's 前）');
      }
    }
  }, 400);
}
