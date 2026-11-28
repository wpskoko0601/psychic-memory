/**
 * scripts/engine/lib/spawnJob.mjs —— 引擎作业调用外部脚本的公共壳（2026-10-26，#30）
 *
 * 【为什么要有这层】
 *   引擎作业（health / probes / recommend / paper / forward）的真身都在别的脚本里：
 *   体检是 Node 脚本、信号与影子仓是 Python 脚本。作业文件只该负责「什么时候跑、结果怎么记」，
 *   不该各自手写一遍 child_process —— 那会出现三套超时策略、三套编码处理、三套错误文本。
 *
 * 【三条纪律】
 *   ① 一律异步（execFile），绝不用 xxxSync：同步调用会把事件循环整个卡住，
 *      心跳跟着断，构造测试会把它当成一次真的「引擎断跳」。
 *   ② 超时必须显式：超时按「超时」记，不按「脚本报错」记 —— 两者处置不同。
 *   ③ 输出只留尾部若干行：判据要看得到失败原因，但不能把几 MB 日志灌进 state.json。
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run_ = promisify(execFile);

/**
 * Python 子进程必须显式拿 UTF-8（2026-10-27 修 #2）
 *
 * 【踩过什么】auto_daily.bat 里设了 PYTHONUTF8 / PYTHONIOENCODING，所以从 .bat 起的那条链
 *   中文输出是好的；但引擎走的是 Node spawn，继承的是 8090 服务进程的 env —— **没有**这两个变量。
 *   Windows 上 Python 对管道默认按 cp936(GBK) 写 stdout，Node 再按 utf8 解 ⇒ 全是 U+FFFD。
 *   实证：`ui/publish/engine/state.json` 里 paper.digest 变成「Ӱ�ӷ����� data\shadow\...」。
 *   digest / tail 是排障唯一线索，乱码等于线索全废 —— 所以这两行不是优化，是必需品。
 */
const PY_ENV = { PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' };

/**
 * stdout/stderr 解码：先按 UTF-8，出现替换字符再按 GBK 试一次。
 * 解码只在**这一处**做（各作业不许各自 TextDecoder），与 proxy.mjs 的 decodeText 同一思路。
 */
function decodeOut(buf) {
  if (!buf) return '';
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf), 'utf8');
  if (b.length === 0) return '';
  const utf8 = b.toString('utf8');
  if (!utf8.includes('\uFFFD')) return utf8;
  try {
    const gbk = new TextDecoder('gbk').decode(b);
    /* 两种解都带替换字符 ⇒ 说不清是什么编码，宁可交回 utf8 也不要瞎猜 */
    return gbk.includes('\uFFFD') ? utf8 : gbk;
  } catch {
    return utf8;
  }
}

/** 项目根（ui/ 的上一级，Python 侧在这里） */
export function projRootOf(ctx) {
  return path.dirname(ctx.root);
}

/** 优先用项目 venv 里的 Python，没有再退回 PATH 里的 python3/python */
export function pythonOf(ctx) {
  const root = projRootOf(ctx);
  for (const rel of ['.venv/Scripts/python.exe', '.venv/bin/python', '.venv/bin/python3']) {
    const p = path.join(root, rel);
    if (fs.existsSync(p)) return p;
  }
  return process.platform === 'win32' ? 'python' : 'python3';
}

/**
 * 跑一个外部命令，永远不抛（失败信息在返回值里）。
 * @returns {Promise<{ok:boolean, code:number, timedOut:boolean, ms:number, stdout:string, stderr:string, tail:string[]}>}
 */
export async function runStep({ cmd, args = [], cwd, timeoutMs = 600000, env }) {
  const t0 = Date.now();
  try {
    const r = await run_(cmd, args, {
      cwd,
      /* buffer 而不是 'utf8'：让 decodeOut 有机会在 GBK 输出上兜底（见文件头 PY_ENV 说明） */
      encoding: 'buffer',
      timeout: timeoutMs,
      maxBuffer: 32 * 1024 * 1024,
      windowsHide: true,
      env: { ...process.env, ...PY_ENV, ...env }
    });
    const out = decodeOut(r.stdout);
    return { ok: true, code: 0, timedOut: false, ms: Date.now() - t0, stdout: out, stderr: decodeOut(r.stderr), tail: tailOf(out) };
  } catch (e) {
    const timedOut = !!(e && (e.killed === true || /ETIMEDOUT|timed out/i.test(String(e.message || ''))));
    const out = decodeOut(e && e.stdout);
    const errOut = decodeOut(e && e.stderr) || String((e && e.message) || '');
    return {
      ok: false,
      code: typeof e?.code === 'number' ? e.code : timedOut ? 124 : 1,
      timedOut,
      ms: Date.now() - t0,
      stdout: out,
      stderr: errOut,
      tail: tailOf(out + '\n' + errOut)
    };
  }
}

function tailOf(s, n = 6) {
  return String(s || '')
    .trim()
    .split(/\r?\n/)
    .filter((l) => l.trim())
    .slice(-n);
}

/** 读 JSON 文件，读不到返回 null（不抛） */
export function readJsonSafe(absPath) {
  try {
    if (!fs.existsSync(absPath)) return null;
    return JSON.parse(fs.readFileSync(absPath, 'utf8'));
  } catch {
    return null;
  }
}
