/* AI 接入设置状态 hook —— 自 AiSettings 拆出（P2-4，2026-10-23）。只搬不改。 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  PROVIDER_PRESETS,
  clearProviderConfig,
  fetchProviderModels,
  loadProviderConfig,
  normalizeBaseUrl,
  probeChat,
  providerActive,
  saveProviderConfigAsync,
  suggestBaseUrl
} from '../../lib/aiProvider';
import { clearWencaiKey, loadWencaiKey, saveWencaiKey } from '../../lib/iwencai';
import { fmtDateTime } from '../../utils/format';

export function useAiSettings({ onClose, onSaved }: { onClose: () => void; onSaved: () => void }) {
  const cur = useMemo(() => loadProviderConfig(), []);
  const [useOwn, setUseOwn] = useState<boolean>(providerActive());
  const [presetId, setPresetId] = useState<string>(cur?.presetId || 'deepseek');
  /** 服务商框的显示文本（独立 state：跟着用户敲字走，不被预设标签弹回去） */
  const [providerText, setProviderText] = useState<string>(
    (PROVIDER_PRESETS.find((p) => p.id === (cur?.presetId || 'deepseek')) || PROVIDER_PRESETS[0]).label
  );
  /** 用户在「服务商」框里粘了一个网址 —— 挂起来等确认，不自动写进基础地址 */
  const [pendingUrl, setPendingUrl] = useState('');
  const [baseUrl, setBaseUrl] = useState<string>(cur?.baseUrl || PROVIDER_PRESETS[0].baseUrl);
  const [apiKey, setApiKey] = useState<string>(cur?.apiKey || '');
  /** 模型名：user 没存过时**直接给当前预设的兜底名**。
   *  【2026-10-08 探针实测暴露】默认状态本来就选中了 DeepSeek、地址也填好了，
   *  但模型框是空的 —— 用户只填了密钥、点保存，就被"还没填模型"拦住，
   *  他的感受就是「我填了、也点了、没反应」。默认给一个能用的模型名，这条路才通。 */
  const [model, setModel] = useState<string>(
    cur?.model ||
      (PROVIDER_PRESETS.find((p) => p.id === (cur?.presetId || 'deepseek')) || PROVIDER_PRESETS[0]).defaultModel ||
      ''
  );
  const [showKey, setShowKey] = useState(false);
  const [models, setModels] = useState<string[]>([]);
  const [testing, setTesting] = useState(false);
  const [msg, setMsg] = useState('');
  const [msgOk, setMsgOk] = useState(false);
  const [testedAt, setTestedAt] = useState('');
  /** 是否已存有自有密钥（用于"清除"按钮的显隐）—— 必须走 state，否则清除后按钮不会消失 */
  const [hasKey, setHasKey] = useState<boolean>(providerActive());
  /* 问财（同花顺 SkillHub 官方数据接口）—— 可选：不填只影响 wencai 工具，其它功能照常 */
  const [wencaiKey, setWencaiKey] = useState<string>(loadWencaiKey());
  const [wencaiShow, setWencaiShow] = useState(false);
  const [wencaiMsg, setWencaiMsg] = useState('');
  const [wencaiMsgOk, setWencaiMsgOk] = useState(false);
  /* 【2026-10-08 用户反馈「点击保存咋都没反应」】
   *  保存的结果一律写在底部按钮旁边（foot 是固定可见的，不受 body 滚动影响）：
   *    · 校验不过 → 红字写明缺什么
   *    · 浏览器不让存（无痕/微信内置）→ 红字写明是这个原因
   *    · 成功 → 绿字 + 自动关闭弹层
   *  并且每条都带 HH:MM:SS —— 连点两次同一条错误时，时间戳在变就说明按钮真的响应了。 */
  const [footMsg, setFootMsg] = useState('');
  const [footOk, setFootOk] = useState(false);
  const [closing, setClosing] = useState(false);

  const setFoot = (t: string, ok: boolean) => {
    setFootMsg(t + ' · ' + fmtDateTime(new Date()));
    setFootOk(ok);
  };

  /** 保存成功后延迟关闭：先让用户看见反馈，再收起来（"点了没反应"的另一半原因就是存完不关）。 */
  const closeSoon = () => {
    setClosing(true);
    window.setTimeout(onClose, 1000);
  };

  /* 【第三种"点了没反应"】手机软键盘弹出时，fixed 居中的弹层底部会被键盘盖住 ——
   *  而「保存」正好在底部。用户手指按的是键盘，或按不到按钮，表现就是"没反应"。
   *  用 visualViewport 量出被键盘吃掉的高度：>0 就切"顶部对齐 + 收缩高度"（见 CSS .kb-open）。 */
  const [kb, setKb] = useState(0);
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return;
    const onResize = () => {
      const hidden = Math.max(0, window.innerHeight - vv.height - vv.offsetTop);
      setKb(hidden > 90 ? Math.round(hidden) : 0);
    };
    vv.addEventListener('resize', onResize);
    vv.addEventListener('scroll', onResize);
    onResize();
    return () => {
      vv.removeEventListener('resize', onResize);
      vv.removeEventListener('scroll', onResize);
    };
  }, []);

  const saveWencai = () => {
    const k = wencaiKey.trim();
    if (!k) {
      setWencaiMsg('先把 Key 粘进来');
      setWencaiMsgOk(false);
      return setFoot('问财 Key 还没填 —— 先把 Key 粘进输入框', false);
    }
    const r = saveWencaiKey(k);
    setWencaiMsgOk(r.ok);
    setWencaiMsg(r.ok ? '问财 Key 已保存（只在这台设备上）—— AI 助手现在能查财务/选股/新闻/研报了' : r.error);
    setFoot(r.ok ? '✓ 问财 Key 已保存' : '问财 Key ' + r.error, r.ok);
  };

  const clearWencai = () => {
    const r = clearWencaiKey();
    setWencaiKey('');
    setWencaiMsgOk(r.ok);
    setWencaiMsg(r.ok ? '已清除问财 Key，AI 助手不再调用问财' : r.error);
    setFoot(r.ok ? '已清除问财 Key' : r.error, r.ok);
  };

  const preset = PROVIDER_PRESETS.find((p) => p.id === presetId) || PROVIDER_PRESETS[0];
  /** 基础地址写歪了（填成官网/登录页）时的纠正提示 —— 只提示，改不改由用户点 */
  const baseFix = useMemo(() => suggestBaseUrl(baseUrl), [baseUrl]);

  const pickPreset = (id: string) => {
    const prev = PROVIDER_PRESETS.find((x) => x.id === presetId);
    const cur = model.trim();
    /* 【2026-10-08 巡视员发现】切服务商时旧模型名会残留：先选 DeepSeek 测出 deepseek-chat，
     * 再切智谱 —— model 还是 deepseek-chat，存进去必然 400/404。
     * 判据：当前模型名"不是用户针对新服务商手填的" → 换成新预设的兜底名。
     * 用户针对当前预设自己手改的名字一律不动。
     * 【2026-10-09 巡视员复验·补漏】上一版只认"当前名 == 上一预设的兜底名"，
     *  漏了「上一预设是自定义」这条路：自定义没有兜底名可比，
     *  于是从自定义切到任一预设时，会把在自定义下填的名字（如 gpt-4o）原样带到 DeepSeek 上。
     *  自定义的地址都换了，旧名对新服务商必然无效 —— 一并替换。 */
    const fromCustom = !prev || !prev.defaultModel;
    const wasPresetDefault = fromCustom || !cur || cur === prev.defaultModel;
    setPresetId(id);
    const p = PROVIDER_PRESETS.find((x) => x.id === id);
    if (p && p.baseUrl) setBaseUrl(p.baseUrl);
    if (p) setProviderText(p.label);
    if (p && p.defaultModel && wasPresetDefault) setModel(p.defaultModel);
    setModels([]);
    setMsg('');
  };

  /** 服务商框（可输入可粘贴）。【2026-10-08 二次改 —— 用户令：两个框不许互相跟着变】
   *  · 输入的是预设名 → 选中它，并把该预设的地址填进基础地址（这是用户主动选服务商，应当联动）
   *  · 输入的是网址 → **一个字都不改基础地址**，只把网址挂起来，等用户点「填到基础地址」才写过去
   *  · 其它文字 → 当搜索词，不改任何东西
   *  上一版的错：粘网址就直接覆盖基础地址 —— 用户想分别填两个框时被反复冲掉，等于逼他填不对。 */
  const onProviderInput = (text: string) => {
    const t = text.trim();
    setProviderText(text);
    /* 【2026-10-08 巡视员探针暴露】只做严格相等匹配太脆：用户手打"DeepSeek（深度求索）"时，
     * 括号用了半角、或多打了空格，就匹配不上 → 落到"自定义"分支 → 没有兜底模型名 →
     * 保存时被"还没填模型"拦住。这里归一化后比较（去空格、全角半角括号视为同一个）。 */
    const norm = (s: string) => s.trim().toLowerCase().replace(/[\s（）()【】\[\]]/g, '');
    const hit = PROVIDER_PRESETS.find((p) => p.label === t || p.id === t || norm(p.label) === norm(t));
    if (hit) {
      setPendingUrl('');
      pickPreset(hit.id);
      return;
    }
    if (/^https?:\/\//i.test(t)) {
      setPresetId('custom');
      setPendingUrl(t);
      setMsg('');
      setMsgOk(false);
      return;
    }
    setPendingUrl('');
    setPresetId('custom');
    setMsg('');
  };

  /** 把「服务商」框里的网址写进基础地址 —— 只能由用户点按钮触发，不自动。 */
  const applyPendingUrl = () => {
    if (!pendingUrl) return;
    setBaseUrl(pendingUrl);
    setPendingUrl('');
    setModels([]);
    setMsg('已把地址填进「基础地址」');
    setMsgOk(true);
  };

  /** 真正把配置写进本地存储 —— 「保存」按钮与「测试连接成功后的自动启用」共用这一段。
   *  【2026-10-08 用户报「我填了提示连接成功，又提示我充额度，我额度多着呢」】
   *  根因就在这里：「测试连接」与「保存」原本是两个互不相干的按钮 ——
   *  测试成功只证明 GET /models 通了，**配置一个字都没写进去**。
   *  用户看到绿字「连接成功」，理所当然以为已经切到自己的 key，
   *  实际提问时还在走站点内置，报的是**站点**的额度。
   *  结论：**「连接成功」必须等于「已启用」**，否则就是在骗用户。 */
  const commitSave = useCallback(
    async (override?: { model?: string }): Promise<{ ok: boolean; error?: string }> => {
      const m = (override && override.model !== undefined ? override.model : model).trim();
      if (pendingUrl && pendingUrl !== normalizeBaseUrl(baseUrl)) {
        return { ok: false, error: '你粘在「服务商」里的地址还没进去 —— 请点上面的「填到基础地址」按钮' };
      }
      const b = normalizeBaseUrl(baseUrl);
      if (!b) return { ok: false, error: '还没填「基础地址」' };
      if (!/^https?:\/\//i.test(b)) return { ok: false, error: '「基础地址」要以 https:// 开头（现在填的是：' + b.slice(0, 40) + '）' };
      if (!apiKey.trim()) return { ok: false, error: '还没填「密钥」' };
      if (!m) return { ok: false, error: '还没填「模型」—— 可以先点「测试连接」把可选模型拉出来' };
      /* 【2026-10-26 #38】用异步版：密钥交服务端托管，必须等到它回话才算保存成功 ——
         同步版只能证明"本地写了"，证明不了"服务端收下了"，那正是这次的病根。 */
      const r = await saveProviderConfigAsync({ presetId, baseUrl: b, apiKey: apiKey.trim(), model: m });
      if (!r.ok) return { ok: false, error: r.error };
      setHasKey(true);
      return { ok: true };
    },
    [pendingUrl, baseUrl, apiKey, model, presetId]
  );

  /**
   * 测试连接：**两步**，绿字只在真出字之后才出现。
   *
   * 【2026-10-09 修·这是"假绿灯"的根因】原来只调 `fetchProviderModels`（GET /models）
   *   就算成功。实测某些网关（Agnes）的 /models 会被 CDN **间歇性缓存**，
   *   完全无效的 key 也能拿到 200 + 12 个模型名 —— 用户看到绿字以为配好了，
   *   提问时才报密钥无效。现在必须再发一次真实对话（probeChat）才认。
   *
   * 顺序也改了：先出清单拿到候选模型名，再用它去验证密钥。
   */
  const test = useCallback(async () => {
    setTesting(true);
    setMsg('');
    setModels([]);
    try {
      /* 第一步：地址通不通 + 有哪些模型名 */
      const r = await fetchProviderModels(baseUrl, apiKey);
      setModels(r.models);
      if (!r.ok) {
        setMsg(r.message);
        setMsgOk(false);
        setTestedAt(fmtDateTime(new Date()));
        return;
      }
      /* 挑一个模型名来验证：优先用户已填的（他可能知道自己要哪个），
       * 否则用清单里第一个，再退到预设兜底名。 */
      const pref = preset.defaultModel || '';
      const candidates = [model.trim(), ...r.models, pref]
        .filter((x): x is string => !!x)
        .filter((x, i, arr) => arr.indexOf(x) === i);

      /* 第二步：真发一次对话。任何一个候选模型名能出字，就算密钥有效。 */
      let lastErr = '';
      let usedModel = '';
      for (const c of candidates) {
        const p = await probeChat(baseUrl, apiKey, c);
        if (p.ok) {
          usedModel = c;
          break;
        }
        lastErr = p.message;
        /* 401/402/429 是密钥/账号层的问题，换模型名也没用 —— 不必再试下一个。 */
        if (p.status === 401 || p.status === 403 || p.status === 402 || p.status === 429) {
          lastErr = p.message;
          break;
        }
      }

      if (!usedModel) {
        setMsg('密钥没能通过验证：' + lastErr);
        setMsgOk(false);
        setTestedAt(fmtDateTime(new Date()));
        setFoot('❌ 密钥没验证通过 —— ' + lastErr + '（配置没有写入，避免「看着能连、实际不能用」）', false);
        return;
      }

      setMsg('✓ 密钥有效，' + usedModel + ' 已实测能出字（找到 ' + r.models.length + ' 个模型）');
      setMsgOk(true);
      setTestedAt(fmtDateTime(new Date()));
      if (usedModel !== model) setModel(usedModel);
      const sv = await commitSave({ model: usedModel });
      if (!sv.ok) {
        /* 别把话说矛盾（巡视员 2026-10-08 指出）：测试成功 + 红字"没保存"同屏会让人以为坏了。
         * 实际情况是"连上了，还差一步就能启用"，措辞必须给出下一步。 */
        setFoot('密钥已验证有效，但还不能启用 —— ' + (sv.error || '') + '；填好后点「保存并使用」', false);
        return;
      }
      onSaved(); // 让助手顶部的来源回显立刻更新
      setFoot('✓ 密钥已验证并启用 —— AI 助手现在用你自己的密钥（不花站点积分）', true);
    } catch (e) {
      setMsg('测试出错：' + String((e as Error)?.message || e).slice(0, 80));
      setMsgOk(false);
    } finally {
      setTesting(false);
    }
  }, [baseUrl, apiKey, model, preset, commitSave, onSaved]);

  /* 【2026-10-26 #38】改为 async：保存要等服务端确认收下密钥，
     只写本地不算数（那正是"连接成功但没启用"的老病）。 */
  const save = async () => {
    if (closing) return;
    if (!useOwn) {
      const r = clearProviderConfig();
      if (!r.ok) return setFoot(r.error, false);
      setHasKey(false);
      setFoot('已切回「站点内置」（AI 走站点算力，需要登录）', true);
      onSaved();
      closeSoon();
      return;
    }
    const r = await commitSave();
    if (!r.ok) return setFoot(r.error || '保存失败', false);
    setFoot('✓ 已保存并启用，AI 助手现在用你自己的密钥（不花站点积分）', true);
    onSaved();
    closeSoon();
  };

  const reset = () => {
    const r = clearProviderConfig();
    if (!r.ok) return setFoot(r.error, false);
    setUseOwn(false);
    setHasKey(false);
    setApiKey('');
    setModel('');
    setModels([]);
    setMsg('');
    setFoot('已清除自有密钥，回到「站点内置」', true);
    onSaved();
  };

  return {
    kb, useOwn, setUseOwn, providerText, onProviderInput,
    pendingUrl, setPendingUrl, applyPendingUrl,
    baseUrl, setBaseUrl, apiKey, setApiKey, model, setModel,
    showKey, setShowKey, models, setModels,
    testing, test, msg, msgOk, setMsg, setMsgOk, testedAt,
    preset, baseFix, save, reset, closing, hasKey,
    wencaiKey, setWencaiKey, wencaiShow, setWencaiShow,
    wencaiMsg, wencaiMsgOk, saveWencai, clearWencai,
    footMsg, footOk
  };
}
