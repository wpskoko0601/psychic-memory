// scripts/probe-api.mjs —— 服务端**行为**验证（2026-10-27 新增）
//
// 【为什么要这个文件】
//   audit.mjs 的判据是「源码里有没有这行字」（正则扫形状）。它能证明"写了"，
//   证明不了"能用"。2026-10-27 实测踩到的两类事故，它一个都没拦住：
//     ① 路由在本地加了、云端副本没同步 ⇒ 前端 fetch 拿到的是 index.html，
//        `r.json()` 抛错被 catch 成 null ⇒ 界面上什么都不显示、也不报错；
//     ② 安全头/限频/字段白名单写了但没挂在真实响应上（写错分支、被 writeHead 覆盖）。
//   所以这里补一层：**起一个真进程，打真请求，断言真响应**。
//
// 【怎么跑】node scripts/probe-api.mjs      退出码 0=全过 / 1=有 FAIL / 2=环境不满足(跳过)
//   · 端口随机，HEZONG_AUTOSTART=0（只开端口，不触发引擎/日更/看门狗）
//   · 需要外网的两个断言（/api/q、/api/batch）在断网时记 SKIP，不算失败
//
// 【纪律】只读。不发 POST 到写接口，不碰 DB，不写任何文件。

import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const UI = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const PORT = 18800 + Math.floor(Math.random() * 100);
const HOST = '127.0.0.1';

const results = [];
const pass = (id, note = '') => results.push({ id, ok: true, note });
const skip = (id, note = '') => results.push({ id, ok: true, skip: true, note });
const fail = (id, note = '') => results.push({ id, ok: false, note });

const agent = new http.Agent({ keepAlive: true, maxSockets: 8 });

function req(pathname, { method = 'GET', headers = {}, body = null, timeout = 15000 } = {}) {
  return new Promise((resolve) => {
    const r = http.request(
      { host: HOST, port: PORT, path: pathname, method, headers, agent, timeout },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () =>
          resolve({
            status: res.statusCode || 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8')
          })
        );
      }
    );
    r.on('timeout', () => r.destroy(new Error('timeout')));
    r.on('error', (e) => resolve({ status: 0, headers: {}, body: '', error: String(e.message || e) }));
    if (body) r.write(body);
    r.end();
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitReady(ms = 15000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const r = await req('/api/health', { timeout: 1500 });
    if (r.status === 200) return true;
    await sleep(250);
  }
  return false;
}

const ALLOWED_Q = '/api/q?u=' + encodeURIComponent('https://qt.gtimg.cn/q=sh600519');

async function main() {
  const child = spawn(process.execPath, ['server/proxy.mjs'], {
    cwd: UI,
    env: { ...process.env, PORT: String(PORT), HEZONG_AUTOSTART: '0' },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let stderr = '';
  child.stderr.on('data', (c) => (stderr += String(c)));

  try {
    if (!(await waitReady())) {
      console.log('SKIP  服务没起来（端口被占 / node 版本不够？）：' + stderr.slice(-300));
      process.exitCode = 2;
      return;
    }

    /* 1) 安全响应头：首页 */
    {
      const r = await req('/');
      const need = ['x-content-type-options', 'x-frame-options', 'referrer-policy', 'strict-transport-security'];
      const miss = need.filter((h) => !r.headers[h]);
      if (r.status !== 200) fail('A1 首页 200', 'status=' + r.status);
      else if (miss.length) fail('A1 首页 200', '缺安全头：' + miss.join('/'));
      else pass('A1 安全头在首页响应上', 'ETag=' + (r.headers.etag || '-'));
    }

    /* 2) 安全响应头：JSON 接口（容易被 writeHead 覆盖的那种） */
    {
      const r = await req('/api/health');
      let j = null;
      try {
        j = JSON.parse(r.body);
      } catch {
        /* 下面断言会报 */
      }
      const miss = ['x-content-type-options', 'strict-transport-security'].filter((h) => !r.headers[h]);
      if (r.status !== 200 || !j || j.ok !== true) fail('A2 /api/health', 'status=' + r.status + ' body=' + r.body.slice(0, 80));
      else if (miss.length) fail('A2 /api/health', 'JSON 接口丢了安全头：' + miss.join('/'));
      else pass('A2 JSON 接口也带安全头');
    }

    /* 3) 中转接口存在且参数校验在工作 */
    {
      const r = await req('/api/q');
      if (r.status === 400) pass('A3 /api/q 缺参返回 400');
      else fail('A3 /api/q 缺参返回 400', 'status=' + r.status + ' body=' + r.body.slice(0, 60));
    }

    /* 4) 外站 Origin 必须被挡（CORS * + 无鉴权的滥用面） */
    {
      const r = await req(ALLOWED_Q, { headers: { Origin: 'https://evil.example' } });
      if (r.status === 403 && /origin not allowed/.test(r.body)) pass('A4 外站 Origin 被拒 403');
      else fail('A4 外站 Origin 被拒 403', 'status=' + r.status + ' body=' + r.body.slice(0, 60));
    }

    /* 5) 本站/无 Origin 正常放行（含上游；断网记 SKIP） */
    {
      const r = await req(ALLOWED_Q);
      if (r.status === 200 && r.body.length > 20) pass('A5 无 Origin 正常中转', r.body.length + 'B');
      else if (r.status === 502) skip('A5 无 Origin 正常中转', '上游不可达（断网？）');
      else fail('A5 无 Origin 正常中转', 'status=' + r.status + ' body=' + r.body.slice(0, 60));
    }

    /* 6) /api/batch 契约：{urls:[...]} → {results:[...]} */
    {
      const body = JSON.stringify({ urls: ['https://qt.gtimg.cn/q=sh600519'] });
      const r = await req('/api/batch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
        body
      });
      let j = null;
      try {
        j = JSON.parse(r.body);
      } catch {
        /* noop */
      }
      if (r.status === 200 && j && Array.isArray(j.results)) pass('A6 /api/batch 契约', j.results.length + ' 条');
      else if (r.status === 200 && j && j.results && j.results[0] && j.results[0].status === 502) {
        skip('A6 /api/batch 契约', '上游不可达');
      } else fail('A6 /api/batch 契约', 'status=' + r.status + ' body=' + r.body.slice(0, 90));
    }

    /* 7) /engine/state.json 字段白名单：pid / 盘符路径不许外发 */
    {
      const r = await req('/engine/state.json');
      let j = null;
      try {
        j = JSON.parse(r.body);
      } catch {
        /* noop */
      }
      if (r.status !== 200 || !j) fail('A7 state.json 可取', 'status=' + r.status);
      else {
        const leaked = [];
        if (/"(pid|rssMB|budgetMB|startedAt)"\s*:/.test(r.body)) leaked.push('引擎进程字段');
        if (/[A-Za-z]:\\\\/.test(r.body)) leaked.push('本机盘符路径');
        if (leaked.length) fail('A7 state.json 投影', '仍外发：' + leaked.join('/'));
        else pass('A7 state.json 投影干净', 'jobs=' + Object.keys(j.jobs || {}).length);
      }
    }

    /* 8) 曾经静默失效的两条路由：必须回 JSON（回 HTML 就是回归） */
    for (const [id, p] of [['A8 /api/pool/registry', '/api/pool/registry'], ['A9 /api/pick/authority', '/api/pick/authority']]) {
      const r = await req(p);
      let isJson = false;
      try {
        JSON.parse(r.body);
        isJson = true;
      } catch {
        /* noop */
      }
      const ct = String(r.headers['content-type'] || '');
      if (r.status === 200 && isJson && !/text\/html/.test(ct)) pass(id + ' 回 JSON');
      else fail(id + ' 回 JSON', 'status=' + r.status + ' ct=' + ct + ' body=' + r.body.slice(0, 60));
    }

    /* 10) 限频生效：突发 200 次必须出现 429（容量 120 + 2/s 补充） */
    {
      let got429 = 0;
      let gotOther = 0;
      const t0 = Date.now();
      const seq = [];
      /* 800 次：令牌桶 capacity 600 / refill 12（2026-10-28 回调后的新基线）。
       *   【为什么不是 200】原先是 200 次突发，配 capacity 120 正好超桶见 429；
       *   回调到 600 后 200 次**永远撞不到 429** —— A10 从回调那天起就在假过
       *   （限频被改坏也发现不了）。打到 800：前 ~600 放行（缺参 400），超出的必须 429。
       *   缺参 /api/q 同样过令牌桶，但不会放大成上游请求（不打源站）。 */
      for (let i = 0; i < 800; i++) seq.push(req('/api/q', { timeout: 3000 }));
      const rs = await Promise.all(seq);
      for (const r of rs) {
        if (r.status === 429) got429++;
        else gotOther++;
      }
      const ms = Date.now() - t0;
      if (got429 > 0) pass('A10 令牌桶生效', '429×' + got429 + ' / 其它×' + gotOther + ' · ' + ms + 'ms');
      else fail('A10 令牌桶生效', '200 次突发一次 429 都没有（限频没挂上？）');
    }

    /* A10 刚把令牌桶打空（只剩个位数），等 1.5s 回血（12/s ⇒ +18）再跑 A11，
       否则 A11 会撞 429 而误判成"发布域名没放行"。 */
    await new Promise((r) => setTimeout(r, 1500));

    /* 11) 【2026-10-28 P0 回归】发布域名 Origin 必须放行 —— 网关改写 Host 不许误伤。
     *   病因：originAllowed 原来判 `Origin.host === Host 头`；云网关把 Host 改写成容器
     *   内部地址 ⇒ 线上把自己网站的请求全部 403（/api/q /api/batch /api/sector 全灭，
     *   页面「行情源无响应」+ 首屏回退等到超时）。本地起进程时 Host=127.0.0.1:端口，
     *   与 https 发布域名的 Origin **天然不一致** —— 这一条正好复现生产拓扑，
     *   修复前它必 FAIL，回归立刻能看见。 */
    {
      const r = await req(ALLOWED_Q, { headers: { Origin: 'https://stockscope-85624.app.workbuddy.host' } });
      if (r.status === 200 && r.body.length > 20) pass('A11 发布域名 Origin 放行（网关改写 Host 不误伤）', r.body.length + 'B');
      else if (r.status === 502) skip('A11 发布域名 Origin 放行', '上游不可达（断网？）');
      else fail('A11 发布域名 Origin 放行', 'status=' + r.status + ' body=' + r.body.slice(0, 60));
    }
  } finally {
    child.kill();
    agent.destroy();
  }

  /* 汇总 */
  const bad = results.filter((r) => !r.ok);
  for (const r of results) {
    console.log((r.ok ? (r.skip ? 'SKIP  ' : 'PASS  ') : 'FAIL  ') + r.id + (r.note ? '  · ' + r.note : ''));
  }
  console.log('\n合计：' + (results.length - bad.length) + ' 通过 / ' + bad.length + ' 失败');
  process.exitCode = bad.length === 0 ? 0 : 1;
}

main().catch((e) => {
  console.log('FAIL  探针自身异常：' + String((e && e.message) || e));
  process.exitCode = 1;
});
