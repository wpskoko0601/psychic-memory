/**
 * eol-guard.mjs —— 行尾一致性门禁（2026-10-28）
 *
 * 【为什么必须单独有它】
 *   同一晚踩了两次：用脚本批量改 CSS 时按 LF 写回，而这些文件在仓库里是 CRLF。
 *   内容只改了十几行，`git diff` 却显示整个文件被重写（实测一次 +5373/−4976，
 *   另一次 +4075/−3662）——代码评审看到这种 diff 根本没法看，也把真正的改动埋了。
 *   这不是"格式偏好"问题，是**审查成本**问题：假 diff 会让 review 失效。
 *
 * 【判据（只查"整文件换行被改"这一种）】
 *   对 `git diff` 里每个**已修改**文件：
 *     · HEAD 版本是 CRLF、工作区变成纯 LF（或反之）⇒ 红，并给出修复命令；
 *     · 只报告"行尾被整体翻转"的文件，不评判单行新增用哪种行尾。
 *
 * 【用法】
 *   node scripts/eol-guard.mjs          # 只检查（CI / 提交前）
 *   node scripts/eol-guard.mjs --fix    # 把翻转的文件按 HEAD 的行尾改回去
 *   node scripts/eol-guard.mjs --all    # 连未修改文件也查（默认只查改动文件）
 *
 * 【边界】只处理文本文件；二进制（png/db 等）直接跳过。
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const FIX = process.argv.includes('--fix');
const ALL = process.argv.includes('--all');
const ROOT = path.resolve(import.meta.dirname, '..');
const REPO = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: ROOT, encoding: 'utf8' }).trim();

const TEXT_EXT = new Set([
  '.ts', '.tsx', '.js', '.mjs', '.cjs', '.css', '.json', '.md', '.html', '.yml', '.yaml', '.txt', '.py', '.bat', '.sh'
]);

const rel = (abs) => path.relative(REPO, abs).split(path.sep).join('/');

/** 改动文件清单（相对仓库根） */
function changedFiles() {
  try {
    const out = execFileSync('git', ['diff', '--name-only', 'HEAD'], { cwd: REPO, encoding: 'utf8' });
    const untracked = execFileSync('git', ['ls-files', '--others', '--exclude-standard'], { cwd: REPO, encoding: 'utf8' });
    return [...out.split('\n'), ...untracked.split('\n')].map((s) => s.trim()).filter(Boolean);
  } catch {
    return [];
  }
}

function headBytes(file) {
  try {
    return execFileSync('git', ['show', 'HEAD:' + file], { cwd: REPO, maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    return null; // 新文件（HEAD 里没有）
  }
}

const crlfCount = (buf) => {
  let n = 0;
  for (let i = 0; i < buf.length - 1; i++) if (buf[i] === 13 && buf[i + 1] === 10) n++;
  return n;
};

const list = ALL
  ? execFileSync('git', ['ls-files'], { cwd: REPO, encoding: 'utf8' }).split('\n').filter(Boolean)
  : changedFiles();

const bad = [];
let checked = 0;

for (const file of list) {
  const ext = path.extname(file).toLowerCase();
  if (!TEXT_EXT.has(ext)) continue;
  const abs = path.join(REPO, file);
  if (!fs.existsSync(abs)) continue; // 已删除
  const head = headBytes(file);
  if (!head) continue; // 新增文件：没有"翻转"可言

  const cur = fs.readFileSync(abs);
  const hCRLF = crlfCount(head);
  const cCRLF = crlfCount(cur);
  checked++;

  const headIsCRLF = hCRLF > 0 && hCRLF >= (head.toString('utf8').split('\n').length - 1) * 0.8;
  const curIsCRLF = cCRLF > 0 && cCRLF >= (cur.toString('utf8').split('\n').length - 1) * 0.8;

  if (headIsCRLF !== curIsCRLF) {
    bad.push({ file, from: headIsCRLF ? 'CRLF' : 'LF', to: curIsCRLF ? 'CRLF' : 'LF', abs });
  }
}

if (!bad.length) {
  console.log('[eol-guard] ' + checked + ' 个文本文件行尾一致（无整文件翻转）');
  process.exit(0);
}

console.log('[eol-guard] 发现 ' + bad.length + ' 个文件被整体翻转了行尾：');
for (const b of bad) console.log('  · ' + b.file + '：' + b.from + ' → ' + b.to);

if (FIX) {
  let fixed = 0;
  for (const b of bad) {
    const cur = fs.readFileSync(b.abs);
    const txt = cur.toString('utf8').replace(/\r\n/g, '\n');
    const out = b.from === 'CRLF' ? txt.replace(/\n/g, '\r\n') : txt;
    fs.writeFileSync(b.abs, out);
    fixed++;
  }
  console.log('[eol-guard] 已按 HEAD 行尾修复 ' + fixed + ' 个文件；重新跑一次确认。');
  process.exit(0);
}

console.log('\n修复：node scripts/eol-guard.mjs --fix   （按 HEAD 的行尾整体写回，内容不变）');
console.log('根因：批量脚本按 LF 写回了 CRLF 文件 —— 写文件时用 newline="" 保留原始行尾，或写后跑本脚本。');
process.exit(1);
