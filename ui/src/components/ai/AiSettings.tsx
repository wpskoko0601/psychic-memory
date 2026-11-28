// AI 接入设置 —— 让用户自己选 AI 从哪来
//
// 【两种来源】
//   ① 站点内置：走云网关，花站点所有者的积分 → 必须登录（公开链接不能敞开给人刷额度）
//   ② 我自己的密钥：填自己的大模型 key，走自己的账号，不花站点积分 → 不需要登录
//
// 【为什么能直连、不需要后端】见 src/lib/aiProvider.ts 顶部实测记录。
//
// 【密钥放哪】只写这台设备的 localStorage。不上传、不同步、不进数据库。
//   界面上必须把这件事说清楚 —— 用户把 key 交出来之前有权知道它去哪了。
//
// 拆分（P2-4，2026-10-23）：全部状态与处理函数在 useAiSettings，本文件只留弹层 JSX。只搬不改。
import type { CSSProperties } from 'react';
import { PROVIDER_PRESETS } from '../../lib/aiProvider';
import { loadWencaiKey } from '../../lib/iwencai';
import { useAiSettings } from './useAiSettings';

export function AiSettings({ onClose, onSaved }: { onClose: () => void; onSaved: () => void }) {
  const {
    kb, useOwn, setUseOwn, providerText, onProviderInput,
    pendingUrl, setPendingUrl, applyPendingUrl,
    baseUrl, setBaseUrl, apiKey, setApiKey, model, setModel,
    showKey, setShowKey, models, setModels,
    testing, test, msg, msgOk, setMsg, setMsgOk, testedAt,
    preset, baseFix, save, reset, closing, hasKey,
    wencaiKey, setWencaiKey, wencaiShow, setWencaiShow,
    wencaiMsg, wencaiMsgOk, saveWencai, clearWencai,
    footMsg, footOk
  } = useAiSettings({ onClose, onSaved });

  return (
    <>
      <div className="ais-mask" onClick={onClose} />
      <div
        className={'ais-card' + (kb ? ' kb-open' : '')}
        style={{ '--ais-kb': kb + 'px' } as unknown as CSSProperties}
        role="dialog"
        aria-label="AI 接入设置"
      >
        <div className="ais-head">
          <b>AI 从哪来</b>
          <button className="ai-x" onClick={onClose} type="button" aria-label="关闭">
            ×
          </button>
        </div>

        <div className="ais-body">
          <label className={'ais-opt' + (useOwn ? '' : ' on')}>
            <input type="radio" name="ais-src" checked={!useOwn} onChange={() => setUseOwn(false)} />
            <span>
              <b>站点内置</b>
              <em>花站点的积分，需要登录。不用自己申请任何东西。</em>
            </span>
          </label>

          <label className={'ais-opt' + (useOwn ? ' on' : '')}>
            <input type="radio" name="ais-src" checked={useOwn} onChange={() => setUseOwn(true)} />
            <span>
              <b>我自己的密钥</b>
              <em>走你自己的账号与账单，不花站点积分，也不需要登录。</em>
            </span>
          </label>

          {useOwn && (
            <div className="ais-form">
              <div className="ais-row">
                <label className="ais-lab">服务商</label>
                {/* 可输入可粘贴（2026-10-08 用户要求）：不再用锁死的下拉框。
                    点右侧箭头仍可从预设里选（datalist），也可以直接把地址粘进来。 */}
                <input
                  className="ais-in"
                  type="text"
                  list="ais-presets"
                  value={providerText}
                  placeholder="选一个，或直接粘贴接口地址"
                  autoComplete="off"
                  spellCheck={false}
                  onChange={(e) => onProviderInput(e.target.value)}
                />
                <datalist id="ais-presets">
                  {PROVIDER_PRESETS.map((p) => (
                    <option key={p.id} value={p.label} />
                  ))}
                </datalist>
              </div>
              {/* 服务商框下面这块提示：粘了网址时给出「填到基础地址」按钮（点了才动），
                  否则显示当前预设的说明。 */}
              {pendingUrl ? (
                <div className="ais-fix">
                  <span>你粘的是网址。要把它当基础地址用吗？</span>
                  <button className="btn btn-sm" type="button" onClick={applyPendingUrl}>
                    填到基础地址
                  </button>
                  <button className="btn btn-sm" type="button" onClick={() => setPendingUrl('')}>
                    不用
                  </button>
                </div>
              ) : (
                <div className="ais-hint">{preset.hint}</div>
              )}

              <div className="ais-row">
                <label className="ais-lab">基础地址</label>
                <input
                  className="ais-in"
                  type="text"
                  inputMode="url"
                  autoComplete="off"
                  spellCheck={false}
                  value={baseUrl}
                  placeholder="https://api.example.com/v1"
                  onChange={(e) => {
                    setBaseUrl(e.target.value);
                    setModels([]);
                  }}
                />
              </div>
              {/* 地址写歪的纠正提示：说清楚为什么不对 + 正确的地址 + 一个"用这个地址"按钮。
                  不自动替换 —— 用户填的东西只有他能改（2026-10-08 用户令）。 */}
              {baseFix && (
                <div className="ais-fix bad">
                  <span>
                    {baseFix.why}
                    {baseFix.suggest ? ' —— 正确地址：' : ''}
                  </span>
                  {baseFix.suggest && <code className="ais-fix-url">{baseFix.suggest}</code>}
                  {baseFix.suggest && (
                    <button
                      className="btn btn-sm"
                      type="button"
                      onClick={() => {
                        setBaseUrl(baseFix.suggest);
                        setModels([]);
                        setMsg('已把基础地址改成 ' + baseFix.suggest);
                        setMsgOk(true);
                      }}
                    >
                      用这个地址
                    </button>
                  )}
                </div>
              )}

              <div className="ais-row">
                <label className="ais-lab">密钥</label>
                <div className="ais-keywrap">
                  <input
                    className="ais-in"
                    type={showKey ? 'text' : 'password'}
                    value={apiKey}
                    placeholder="sk-..."
                    autoComplete="off"
                    spellCheck={false}
                    onChange={(e) => {
                      setApiKey(e.target.value);
                      setModels([]);
                    }}
                  />
                  <button className="btn btn-sm" type="button" onClick={() => setShowKey((v) => !v)}>
                    {showKey ? '隐藏' : '显示'}
                  </button>
                </div>
              </div>

              <div className="ais-row">
                <label className="ais-lab">模型</label>
                <input
                  className="ais-in"
                  type="text"
                  list="ais-models"
                  value={model}
                  placeholder="先测连接，会列出可用模型"
                  onChange={(e) => setModel(e.target.value)}
                />
                <datalist id="ais-models">
                  {models.map((m) => (
                    <option key={m} value={m} />
                  ))}
                </datalist>
              </div>

              <div className="ais-actions">
                <button className="btn btn-sm" type="button" onClick={() => void test()} disabled={testing}>
                  {testing ? '连接中…' : '测试连接'}
                </button>
                {/* 表单内也放一个保存：手机填完最后一个框，手指就在这儿，不用去够底部
                    （底部那个在软键盘弹出时还可能被挡）。两个按钮行为完全一样。 */}
                <button className="btn btn-sm btn-primary" type="button" onClick={save} disabled={closing}>
                  {closing ? '已保存' : '保存并使用'}
                </button>
                {models.length > 0 && <span className="ais-sub">{models.length} 个模型可选</span>}
              </div>

              {msg && <div className={'ais-msg ' + (msgOk ? 'ok' : 'bad')}>{msg}</div>}
              {testedAt && <div className="ais-stamp">本次测试 {testedAt}</div>}

              <div className="ais-note">
                密钥只保存在这台设备（浏览器本地），不上传服务器、不写进数据库。
                换设备需要重新填。想跨设备用同一个 key，那是另一种做法，需要你明确同意。
              </div>
            </div>
          )}

          {!useOwn && msg && <div className={'ais-msg ' + (msgOk ? 'ok' : 'bad')}>{msg}</div>}

          {/* 问财数据（可选，与上面的对话模型相互独立）：
              给 AI 助手接同花顺问财官方数据 —— 财务/宏观/选股/新闻/公告/研报。 */}
          <div className="ais-wencai">
            <div className="ais-wencai-head">
              <b>问财数据（可选）</b>
              <span className="ais-sub">让 AI 能查财务、按条件选股、搜新闻公告研报</span>
            </div>
            <div className="ais-row">
              <label className="ais-lab">问财 Key</label>
              <div className="ais-keywrap">
                <input
                  className="ais-in"
                  type={wencaiShow ? 'text' : 'password'}
                  value={wencaiKey}
                  placeholder="在 iwencai.com/skillhub 领取"
                  autoComplete="off"
                  spellCheck={false}
                  onChange={(e) => setWencaiKey(e.target.value)}
                />
                <button className="btn btn-sm" type="button" onClick={() => setWencaiShow((v) => !v)}>
                  {wencaiShow ? '隐藏' : '显示'}
                </button>
              </div>
            </div>
            <div className="ais-hint">
              领取步骤：打开 iwencai.com/skillhub → 登录 → 点开任意技能 →「安装方式 · Agent用户」→ 复制 IWENCAI_API_KEY。
            </div>
            <div className="ais-actions">
              <button className="btn btn-sm" type="button" onClick={saveWencai}>
                保存问财 Key
              </button>
              {loadWencaiKey() && (
                <button className="btn btn-sm" type="button" onClick={clearWencai}>
                  清除
                </button>
              )}
            </div>
            {wencaiMsg && <div className={'ais-msg ' + (wencaiMsgOk ? 'ok' : 'bad')}>{wencaiMsg}</div>}
          </div>
        </div>

        <div className="ais-foot">
          {hasKey && (
            <button className="btn btn-sm" type="button" onClick={reset} disabled={closing}>
              清除密钥
            </button>
          )}
          {/* 保存结果固定显示在这里（按钮旁边）：弹层主体是可滚动的，把错误消息留在
              表单中部等于手机上要往上滚才看得见 —— 那就是「点了没反应」。
              每条消息带时间戳：连点两次同一条错误，时间戳在变就说明按钮确实响应了。 */}
          <div className={'ais-foot-msg' + (footMsg ? (footOk ? ' ok' : ' bad') : '')}>
            {footMsg || (hasKey ? '已启用自有密钥' : '未启用自有密钥')}
          </div>
          <div className="ais-foot-right">
            <button className="btn btn-sm" type="button" onClick={onClose}>
              取消
            </button>
            <button className="btn btn-sm btn-primary" type="button" onClick={save} disabled={closing}>
              {closing ? '已保存' : '保存'}
            </button>
          </div>
        </div>
      </div>
    </>
  );
}
