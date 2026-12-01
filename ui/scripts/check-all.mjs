// check-all.mjs —— 唯一巡检入口（卡128 整改：巡检收敛为一）
// 用法：npm run check   或   node scripts/check-all.mjs
// 顺序跑完全部巡检，每项一行结论，最后给一条总账。
// 退出码：0 全过（SKIP 不算失败）/ 1 有 FAIL。
// 设计约束：不重写各探针，只做统一编排与判读——探针内部怎么判保持原样，
// 避免再出现「巡检套巡检、判据两层皮」。
//
// 【2026-11-04 加·两件】
// ① **可跳过指定项**（`--skip=artifact,audit` 或环境变量 `SKIP=artifact`）：
//    发布链路（build-ready）自己已经跑过产物新鲜度，接进来时跳过重复的那一项。
// ② **落报告**（`reports/check-all-<戳>.md`）：
//    原来只有控制台输出 ⇒ 「哪天跑过、几红」查无实据（2026-11-04 实查：巡检总闸
//    从 2026-11-02 起就红着，因为**它压根不在发布路径上**，我天天跑的是另一套构建门禁）。
//    现在每次跑都留痕 ⇒ 断档/红项可追。
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const UI = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const ROOT = path.dirname(UI);

/* 【2026-11-27 修】原来只找 `.venv/Scripts/python.exe`：2026-11-23 之后本机 .venv 的
 *   base 解释器（Python314）已丢失，venv 起不来 → backend / fresh 两项**每天必红**，
 *   报的是 "did not find executable at ...Python314"，与代码无关，白占一条告警。
 *   查找顺序改为项目约定（README）：`.venv312 → .venv → 可用则用`。 */
const PY_CANDIDATES = [
  path.join(ROOT, '.venv312', 'Scripts', 'python.exe'),
  path.join(ROOT, '.venv', 'Scripts', 'python.exe'),
];
const VENV_PY = PY_CANDIDATES.find((p) => fs.existsSync(p)) || 'python';
const hasBackend = fs.existsSync(VENV_PY);

/* 【2026-11-30 用户拍板】所有常驻进程只在云服务器跑，本机零进程 ⇒
   「查运行态」的三项（forward 前向台账 / api 真实响应 / fresh 数据新鲜度）看的必须是服务器，
   本机的数据库与心跳不再代表线上。做法：同一份探针脚本，经 _deploy/remote.py 在服务器上执行，
   stdout 原样回传、退出码透传 ⇒ 判据不分叉（探针内部怎么判一字不改）。
   其余 8 项查的是本机构建的代码与产物，仍在本机跑。 */
const REMOTE = path.join(ROOT, '_deploy', 'remote.py');
/* remote.py 要 paramiko：项目 venv 没装（它只服务量化依赖），系统 python 装了（deploy.py 用的就是它）
   ⇒ 按候选顺序挑第一个能 import paramiko 的，别写死。 */
const REMOTE_PY = [VENV_PY, 'python', 'python3'].find((py) => {
  try { return spawnSync(py, ['-c', 'import paramiko'], { encoding: 'utf8', timeout: 20000 }).status === 0; } catch { return false; }
}) || 'python';
const remoteCmd = (serverCmd) => [REMOTE_PY, REMOTE, '--timeout', '600', serverCmd];
const SERVER_UI = 'cd /opt/quant/ui && ';

/** 要跳过的项（发布链路已经跑过的不重复跑） */
const SKIP = new Set(
  (() => {
    const arg = process.argv.find((a) => a.startsWith('--skip='));
    const raw = arg ? arg.slice(7) : (process.env.SKIP || '');
    return raw.split(',').map((s) => s.trim()).filter(Boolean);
  })()
);

const PROBES = [
  { id: 'selfcheck',  title: '自检（配置/环境一致性）', cmd: ['node', 'scripts/selfcheck.mjs'], cwd: UI },
  { id: 'audit',      title: '工程挑刺（账本/文档断链）', cmd: ['node', 'scripts/audit.mjs'], cwd: UI,
    /* audit 的退出码只代表「有没有 P0」。P1 是常年挂着的债，
       不显示出来就等于默认它不存在。 */
    digest: (t) => {
      const f = /"findings":\s*(\d+)/.exec(t);
      const p0 = /"p0":\s*(\d+)/.exec(t);
      if (!f) return '';
      return `挑出 ${f[1]} 条 · P0 ${p0 ? p0[1] : '?'} 条（P1 明细见 reports/audit-*.md）`;
    } },
  { id: 'screen',     title: '真渲染结构（顶栏/遮罩/溢出）', cmd: ['node', 'scripts/probe-screen.mjs'], cwd: UI },
  /* 【2026-11-04 新增】读数点台账核对 ——
     甲方问「为啥每次巡检没发现、巡检了这么多次」。实查：我历次巡检报告里**一个 src 路径都没有**
     ⇒ 巡检是叙述式的、覆盖范围由我当场决定 ⇒ 「查过哪些角落」无法被机器核对。
     这一项把「角角落落」变成可核对的全集：清单（机器扫代码）== 台账（逐族判定）且无待办。
     判据同时落在 audit C38（结构事实）与本项（每日实跑）。 */
  { id: 'readings',   title: '读数点台账覆盖（角角落落都判过）', cmd: ['node', 'scripts/gen-readings-ledger.mjs', '--check'], cwd: UI,
    digest: (t) => {
      const pts = /清单读数点\s*(\d+)/.exec(t);
      const rev = /待人工核（REVIEW）：\s*(\d+)/.exec(t);
      return `${pts ? pts[1] : '?'} 个读数点全部有判定 · 待人工核 ${rev ? rev[1] : '?'} 族`;
    } },
  /* 【2026-11-04 新增】成绩单链路健康度 ——
     判定日 2027-01-14 的前提：判据文件在 + 聚合脚本能跑 + **台账每天都在落**。
     实查发现前两项已随迁移丢失（已补回），第三项（每天落）没人守 ⇒ 采集链断几天都没人知道。 */
  { id: 'forward',    title: '成绩单链路（判据·聚合·台账连续性）· 服务器', cmd: remoteCmd(SERVER_UI + 'node scripts/probe-forward.mjs'), cwd: ROOT },
  { id: 'artifact',   title: '产物新鲜度', cmd: ['node', 'scripts/probe-artifact.mjs'], cwd: UI },
  /* 【2026-10-27 新增】audit 查的是「源码形状」，这一项查「真实响应」：
     起一个干净服务进程，打真请求，断言路由存在 / 安全头在 / 限频生效 / state.json 不泄漏。 */
  { id: 'api',        title: '服务端行为（路由·安全头·限频·字段白名单）· 服务器', cmd: remoteCmd(SERVER_UI + 'node scripts/probe-api.mjs'), cwd: ROOT },
  { id: 'portfolio',  title: '组合链路', cmd: ['node', 'scripts/probe-portfolio.mjs'], cwd: UI },
  { id: 'risk',       title: '风控链路', cmd: ['node', 'scripts/probe-risk.mjs'], cwd: UI },
  ...(hasBackend
    ? [{ id: 'backend', title: '后端骨架 qs.py verify', cmd: [VENV_PY, 'qs.py', 'verify'], cwd: ROOT },
       { id: 'fresh', title: '数据新鲜度闸门（P0-4）· 服务器', cmd: remoteCmd('cd /opt/quant && .venv/bin/python tools/freshness_gate.py'), cwd: ROOT }]
    : [])
];

const TIMEOUT_MS = 300_000;
const out = [];
let pass = 0, fail = 0, skip = 0;

console.log(`巡检总闸 check-all：${PROBES.length} 项，${new Date().toLocaleTimeString('zh-CN')}\n`);

for (const p of PROBES) {
  /* 【2026-11-04】指定跳过的项（发布链路已单独跑过的不重复跑） */
  if (SKIP.has(p.id)) {
    skip++;
    out.push({ ...p, status: 2, text: '' });
    console.log(`SKIP  ${p.id}  ${p.title}（指定跳过）`);
    continue;
  }
  let r;
  try {
    r = spawnSync(p.cmd[0], p.cmd.slice(1), { cwd: p.cwd, encoding: 'utf8', timeout: TIMEOUT_MS });
  } catch (e) {
    r = { status: 1, stdout: '', stderr: String(e) };
  }
  const status = r.status ?? 1;
  const text = ((r.stdout || '') + (r.stderr || '')).trim();
  out.push({ ...p, status, text });

  if (status === 0) {
    pass++;
    /* 【2026-10-26 修】「PASS」原先只说「没有 P0」，但有 24 条 P1 常年挂着 ——
       一行全绿的结论会把这 24 条藏起来，读的人以为「系统没问题」。
       有 digest 就带上实测数字，让绿色不掩盖欠账。 */
    const d = p.digest ? p.digest(text) : '';
    console.log(`PASS  ${p.id}  ${p.title}${d ? ' · ' + d : ''}`);
  }
  else if (status === 2) { skip++; console.log(`SKIP  ${p.id}  ${p.title}（环境不满足，不算失败）`); }
  else {
    fail++;
    console.log(`FAIL  ${p.id}  ${p.title}`);
    const lines = text.split('\n').filter(Boolean).slice(-12);
    for (const l of lines) console.log('      ' + l.trim().slice(0, 160));
  }
}

console.log(`\n总账：${pass} PASS / ${skip} SKIP / ${fail} FAIL（共 ${out.length} 项）`);
console.log(fail === 0 ? '结论：全绿' : `结论：${fail} 项红，见上方明细`);

/* 【2026-11-04】落报告 ⇒ 「哪天跑过、哪几天没跑、哪次红了」有据可查。
   起因：这次总闸从 2026-11-02 起就红着（本金口径变了、探针期望值没跟着变），
   **而它压根不在发布路径上** ⇒ 我天天跑的构建门禁是另一套 ⇒ 两天空着没人知道。 */
{
  const now = new Date();
  const p2 = (n) => String(n).padStart(2, '0');
  const stamp = `${now.getFullYear()}${p2(now.getMonth() + 1)}${p2(now.getDate())}-${p2(now.getHours())}${p2(now.getMinutes())}${p2(now.getSeconds())}`;
  const dir = path.join(UI, 'reports');
  fs.mkdirSync(dir, { recursive: true });
  const L = [];
  L.push(`# 巡检总闸报告 · ${now.getFullYear()}-${p2(now.getMonth() + 1)}-${p2(now.getDate())} ${p2(now.getHours())}:${p2(now.getMinutes())}`);
  L.push('');
  L.push('> 由 `ui/scripts/check-all.mjs` 生成（**每次运行都落盘**）。');
  L.push('> ⚠️ 这个总闸是**发布路径上的一道门**（`build-ready` 会跑它）⇒ **红了就发不出去**。');
  L.push('> 跳过项：' + (SKIP.size ? [...SKIP].join('、') : '（无）'));
  L.push('');
  L.push('| 项 | 结果 | 说明 |');
  L.push('|---|---|---|');
  for (const o of out) {
    const st = o.status === 0 ? 'PASS' : (o.status === 2 ? 'SKIP' : '**FAIL**');
    let d = '';
    try { d = o.digest ? o.digest(o.text || '') : ''; } catch { d = ''; }
    L.push(`| ${o.id} | ${st} | ${o.title}${d ? ' · ' + d : ''} |`);
  }
  L.push('');
  L.push(`**总账**：${pass} PASS / ${skip} SKIP / ${fail} FAIL（共 ${out.length} 项）`);
  const failed = out.filter((o) => o.status !== 0 && o.status !== 2);
  if (failed.length) {
    L.push('');
    L.push('## 失败项明细（尾部输出）');
    for (const o of failed) {
      L.push('');
      L.push('### ' + o.id + ' · ' + o.title);
      L.push('```');
      for (const l of (o.text || '').split('\n').filter(Boolean).slice(-14)) L.push(l.trim().slice(0, 180));
      L.push('```');
    }
  }
  L.push('');
  const fp = path.join(dir, `check-all-${stamp}.md`);
  fs.writeFileSync(fp, L.join('\n'), 'utf8');
  console.log('报告已落盘：' + fp);
}
process.exit(fail === 0 ? 0 : 1);
