/**
 * server/llm.mjs —— 自有大模型密钥的**服务端托管 + 请求转发**（2026-10-26，#38）
 *
 * 【为什么必须搬到服务端】
 *   原实现（lib/aiProvider.ts 头注写得很坦诚）：apiKey 只写本机 localStorage，
 *   "不上传服务器、不进云端数据库、不写日志 —— 代价是换设备要重填"。
 *   问题在于 localStorage 是**明文**：任何能在这台机器上跑脚本、打开 devtools、
 *   或备份浏览器 profile 的东西，都能直接读到 8 家供应商的 key。
 *   密钥不该以明文形式躺在浏览器存储里。
 *
 * 【现在的形状】
 *   · key 存 `<项目根>/data/llm_keys.json`（已在 .gitignore，权限随用户目录）
 *   · 浏览器只存「用哪家、哪个模型」这种非敏感信息；key 一次都不回传前端
 *   · 所有调用（聊天 / 拉模型 / 测试连接）都经这里转发，前端拿不到 key 也就无从泄漏
 *   · 只接受**本机**请求：这个服务监听 0.0.0.0（局域网可访问看板），
 *     若不设这道门，等于把"用你的 key 调模型"开放给同一个 WiFi 下任何设备
 *
 * 【为什么不干脆用站点内置额度】
 *   站点内置花的是站点所有者的积分；BYOK 的存在就是为了让用户用自己的账号。
 *   两者都要，但都需要"密钥不出这台机器"。
 */
import fs from 'node:fs';
import path from 'node:path';

const PROJ = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..', '..');
const KEY_FILE = path.join(PROJ, 'data', 'llm_keys.json');

/** 只允许真正本机直连（无反代转发头 + loopback 套接字） */
export function isLocal(req) {
  if (req.headers['x-forwarded-for'] || req.headers['x-real-ip']) return false;
  const a = String(req.socket?.remoteAddress || '');
  return a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1' || a.startsWith('127.');
}

function isSafeLlmBaseUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
    const h = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (
      h === 'localhost' ||
      h === '::1' ||
      h === '0.0.0.0' ||
      h.endsWith('.local') ||
      /^127\./.test(h) ||
      /^10\./.test(h) ||
      /^192\.168\./.test(h) ||
      /^169\.254\./.test(h) ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(h) ||
      /^fc00:|^fe80:/i.test(h)
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function readKeys() {
  try {
    return JSON.parse(fs.readFileSync(KEY_FILE, 'utf8'));
  } catch {
    return {};
  }
}

function writeKeys(o) {
  fs.mkdirSync(path.dirname(KEY_FILE), { recursive: true });
  fs.writeFileSync(KEY_FILE, JSON.stringify(o, null, 2), 'utf8');
  try {
    fs.chmodSync(KEY_FILE, 0o600);
  } catch {
    /* Windows 上 chmod 语义有限，尽力而为 */
  }
}

function mask(k) {
  const s = String(k || '');
  if (!s) return '';
  if (s.length <= 10) return s.slice(0, 2) + '****';
  return s.slice(0, 6) + '****' + s.slice(-4);
}

function json(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}

function readBody(req, limit = 4 * 1024 * 1024) {
  return new Promise((resolve) => {
    let n = 0;
    const chunks = [];
    req.on('data', (c) => {
      n += c.length;
      if (n > limit) {
        req.destroy();
        resolve('');
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', () => resolve(''));
  });
}

function normBase(u) {
  return String(u || '').trim().replace(/\/+$/, '');
}

/** 找一个可用的供应商配置：优先指定 providerId，否则取唯一已配置的那家 */
function pickKeys(providerId) {
  const all = readKeys();
  if (providerId && all[providerId]) return { id: providerId, ...all[providerId] };
  const ids = Object.keys(all).filter((k) => all[k] && all[k].apiKey);
  if (ids.length === 1) return { id: ids[0], ...all[ids[0]] };
  if (ids.length > 1) return { id: ids[ids.length - 1], ...all[ids[ids.length - 1]] };
  return null;
}

/**
 * 处理 /api/llm/*。命中返回 true（调用方直接 return），未命中返回 false。
 */
export async function handleLlm(req, res, url, opts = {}) {
  if (!url.pathname.startsWith('/api/llm/')) return false;

  /* 【安全门】本机直连、已通过访问门认证（GATE_PASSWORD 登录态）、或显式开启 ALLOW_REMOTE_LLM=1 才放行 */
  const allowRemote = process.env.ALLOW_REMOTE_LLM === '1';
  const authorized = isLocal(req) || opts.gateAuthenticated === true || allowRemote;
  if (!authorized) {
    json(res, 403, { ok: false, error: '仅限本机或已认证会话访问' });
    return true;
  }

  const sub = url.pathname.slice('/api/llm/'.length);

  /* ---- 状态（不含 key）---- */
  if (sub === 'status' && req.method === 'GET') {
    const c = pickKeys(url.searchParams.get('provider') || undefined);
    if (!c) return json(res, 200, { ok: true, configured: false }), true;
    json(res, 200, {
      ok: true,
      configured: true,
      providerId: c.id,
      baseUrl: c.baseUrl || '',
      model: c.model || '',
      masked: mask(c.apiKey),
      savedAt: c.savedAt || null
    });
    return true;
  }

  /* ---- 保存 / 清除 ---- */
  if (sub === 'key' && req.method === 'POST') {
    let b = {};
    try {
      b = JSON.parse(await readBody(req));
    } catch {
      return json(res, 400, { ok: false, error: 'body 不是 JSON' }), true;
    }
    const providerId = String(b.providerId || 'custom').trim() || 'custom';
    const apiKey = String(b.apiKey || '').trim();
    const baseUrl = normBase(b.baseUrl);
    const model = String(b.model || '').trim();
    const all = readKeys();
    if (!apiKey) {
      delete all[providerId];
      writeKeys(all);
      return json(res, 200, { ok: true, cleared: true }), true;
    }
    if (!isSafeLlmBaseUrl(baseUrl)) return json(res, 400, { ok: false, error: '基础地址不合法或不允许内网地址' }), true;
    if (!model) return json(res, 400, { ok: false, error: '请先选模型' }), true;
    all[providerId] = { apiKey, baseUrl, model, savedAt: new Date().toISOString() };
    writeKeys(all);
    return json(res, 200, { ok: true, masked: mask(apiKey) }), true;
  }

  /* ---- 拉模型清单 ---- */
  if (sub === 'models' && req.method === 'POST') {
    let b = {};
    try {
      b = JSON.parse(await readBody(req));
    } catch {
      return json(res, 400, { ok: false, error: 'body 不是 JSON' }), true;
    }
    const base = normBase(b.baseUrl) || pickKeys(b.providerId)?.baseUrl || '';
    const key = String(b.apiKey || '').trim() || pickKeys(b.providerId)?.apiKey || '';
    if (!base || !isSafeLlmBaseUrl(base)) return json(res, 400, { ok: false, error: '基础地址不合法或缺少' }), true;
    if (!key) return json(res, 400, { ok: false, error: '缺密钥（服务端未托管）' }), true;
    try {
      /* cache-buster 不能省：某些网关的 /models 会被 CDN 缓存，
         对无效 key 也间歇性返回 200 + 完整清单（见 aiProvider.ts 的同名注释）。 */
      const r = await fetch(base + '/models?_probe=' + Math.random().toString(36).slice(2), {
        headers: { Authorization: 'Bearer ' + key }
      });
      const text = await r.text().catch(() => '');
      json(res, 200, { ok: r.ok, status: r.status, text: text.slice(0, 200000) });
    } catch (e) {
      json(res, 502, { ok: false, status: 0, text: String(e?.message || e).slice(0, 200) });
    }
    return true;
  }

  /* ---- 测试连接（真发一次最小对话）---- */
  if (sub === 'probe' && req.method === 'POST') {
    let b = {};
    try {
      b = JSON.parse(await readBody(req));
    } catch {
      return json(res, 400, { ok: false, error: 'body 不是 JSON' }), true;
    }
    const c = pickKeys(b.providerId);
    const base = normBase(b.baseUrl) || c?.baseUrl || '';
    const key = String(b.apiKey || '').trim() || c?.apiKey || '';
    const model = String(b.model || '').trim() || c?.model || '';
    if (!base || !isSafeLlmBaseUrl(base) || !key || !model) return json(res, 400, { ok: false, error: '地址/密钥/模型不齐或不合法' }), true;
    try {
      const r = await fetch(base + '/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
        body: JSON.stringify({ model, messages: [{ role: 'user', content: '你好' }], max_tokens: 8, stream: true })
      });
      if (!r.ok || !r.body) {
        const t = await r.text().catch(() => '');
        json(res, 200, { ok: false, status: r.status, text: t.slice(0, 500) });
        return true;
      }
      /* 只要读到一段正文就算通 —— 与前端 probeChat 的判据一致，不另立标准 */
      const reader = r.body.getReader();
      const dec = new TextDecoder();
      let buf = '';
      let saw = false;
      const t0 = Date.now();
      while (!saw && Date.now() - t0 < 20000) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        for (const line of buf.split('\n')) {
          if (!line.trim().startsWith('data:')) continue;
          const p = line.trim().slice(5).trim();
          if (p === '[DONE]') continue;
          try {
            const j = JSON.parse(p);
            const t = j?.choices?.[0]?.delta?.content;
            if (typeof t === 'string' && t.length) saw = true;
          } catch {
            /* 半截 JSON 跳过 */
          }
        }
      }
      try {
        await reader.cancel();
      } catch {
        /* 已关 */
      }
      json(res, 200, { ok: saw, status: r.status, text: '' });
    } catch (e) {
      json(res, 200, { ok: false, status: 0, text: String(e?.message || e).slice(0, 200) });
    }
    return true;
  }

  /* ---- 聊天（流式转发）---- */
  if (sub === 'chat' && req.method === 'POST') {
    let b = {};
    try {
      b = JSON.parse(await readBody(req));
    } catch {
      return json(res, 400, { ok: false, error: 'body 不是 JSON' }), true;
    }
    const c = pickKeys(b.providerId);
    if (!c) return json(res, 400, { ok: false, error: '服务端没有托管的密钥' }), true;
    const base = normBase(c.baseUrl);
    if (!isSafeLlmBaseUrl(base)) return json(res, 400, { ok: false, error: '托管的基础地址不合法' }), true;
    const body = {
      model: String(b.model || c.model || '').trim(),
      messages: b.messages || [],
      stream: true,
      max_tokens: Number(b.maxTokens) || 800
    };
    if (Array.isArray(b.tools) && b.tools.length) {
      body.tools = b.tools;
      body.tool_choice = 'auto';
    }

    const ac = new AbortController();
    req.on('close', () => {
      try {
        ac.abort();
      } catch {
        /* 已断 */
      }
    });

    let up;
    try {
      up = await fetch(base + '/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + c.apiKey },
        body: JSON.stringify(body),
        signal: ac.signal
      });
    } catch (e) {
      return json(res, 502, { ok: false, error: '上游连不上：' + String(e?.message || e).slice(0, 120) }), true;
    }

    if (!up.ok || !up.body) {
      const t = await up.text().catch(() => '');
      json(res, up.status || 502, { ok: false, error: t.slice(0, 300) });
      return true;
    }

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no'
    });
    try {
      for await (const chunk of up.body) {
        res.write(chunk);
      }
    } catch {
      /* 上游中断：让连接正常结束，前端会按"没收到 [DONE]"处理 */
    } finally {
      try {
        res.end();
      } catch {
        /* 已关 */
      }
    }
    return true;
  }

  json(res, 404, { ok: false, error: '未知的 llm 端点：' + sub });
  return true;
}
