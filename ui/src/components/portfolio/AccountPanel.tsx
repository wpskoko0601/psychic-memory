// 账号面板：登录（手机号验证码）/ 退出 / 云同步状态
//
// 【为什么需要登录】自选股要"跟账号走"（换设备也能取回），云端就必须知道"这份自选股是谁的" ——
//   所以必须有身份。RLS 靠 auth.uid() 判定归属，前端不参与。
//
// 【登录方式】手机号 + 短信验证码（Phone OTP）。这是零配置、最稳的一条路：
//   不需要用户注册微信公众号、不依赖 OAuth 回调域名，注册与登录同一个流程。
//
// 【不破坏原有体验】未登录时应用照常用（自选股存本地）；登录是"可选增强"，不是"进门条件"。
import { useCallback, useEffect, useState } from 'react';
import { cloud, cloudAvailable } from '../../lib/cloud';
import { syncAfterLogin } from '../../lib/watchCloudBridge';

type Phase = 'idle' | 'sending' | 'code-sent' | 'verifying';

export function AccountPanel({ onClose }: { onClose: () => void }) {
  const [phone, setPhone] = useState('');
  const [code, setCode] = useState('');
  const [phase, setPhase] = useState<Phase>('idle');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [who, setWho] = useState<string | null>(null);
  // 验证码挑战要跨事件保存（发码与验码是两个动作，见 skill 的 OTP 契约）
  const [pending, setPending] = useState<{ phone: string; verificationId: string; isExistingUser: boolean } | null>(null);

  useEffect(() => {
    if (!cloudAvailable()) return;
    void (async () => {
      try {
        const { data } = await cloud().auth.getSession();
        if (data) setWho(String((data as { user?: { id?: string } }).user?.id ?? '已登录'));
      } catch {
        /* 未登录 */
      }
    })();
  }, []);

  const sendCode = useCallback(async () => {
    setError(''); setNotice('');
    if (!/^1\d{10}$/.test(phone)) { setError('请输入正确的 11 位手机号'); return; }
    setPhase('sending');
    try {
      const sent = await cloud().auth.sendOtp({ phone });
      if (sent.error) { setError(sent.error.message || '发送失败，请稍后重试'); setPhase('idle'); return; }
      setPending({ phone, ...sent.data });
      setPhase('code-sent');
      setNotice('验证码已发送');
    } catch {
      setError('网络异常，请稍后重试'); setPhase('idle');
    }
  }, [phone]);

  const submit = useCallback(async () => {
    setError('');
    const p = pending;
    if (!p || p.phone !== phone) { setError('请先获取当前手机号的验证码'); return; }
    if (!code.trim()) { setError('请输入验证码'); return; }
    setPhase('verifying');
    try {
      const done = await cloud().auth.verifyOtp({
        phone: p.phone,
        verificationId: p.verificationId,
        isExistingUser: p.isExistingUser,
        token: code.trim()
      });
      if (done.error) { setError(done.error.message || '验证码不正确'); setPhase('code-sent'); return; }
      setPending(null);
      // 登录成功 → 把本地自选股与云端合并
      await syncAfterLogin();
      setWho(String((done.data as { user?: { id?: string } })?.user?.id ?? '已登录'));
      setNotice('登录成功，自选股已同步');
      setPhase('idle');
    } catch {
      setError('网络异常，请稍后重试'); setPhase('code-sent');
    }
  }, [phone, code, pending]);

  const signOut = useCallback(async () => {
    try { await cloud().auth.signOut(); } catch { /* ignore */ }
    setWho(null); setNotice('已退出登录（本机自选股保留）'); setCode(''); setPending(null); setPhase('idle');
  }, []);

  if (!cloudAvailable()) {
    return (
      <div className="account-mask" onClick={onClose}>
        <div className="account-card" onClick={(e) => e.stopPropagation()}>
          <h3>账号与同步</h3>
          <p className="account-hint">云服务暂不可用，自选股仍保存在本机浏览器。</p>
          <button className="btn" onClick={onClose}>知道了</button>
        </div>
      </div>
    );
  }

  return (
    <div className="account-mask" onClick={onClose}>
      <div className="account-card" onClick={(e) => e.stopPropagation()}>
        <h3>账号与云同步</h3>
        {who ? (
          <>
            <p className="account-hint">
              已登录。自选股与荐股记录会同步到云端，换设备登录同一手机号即可取回。
            </p>
            {notice && <p className="account-ok">{notice}</p>}
            <div className="account-actions">
              <button className="btn btn-sm" onClick={() => void syncAfterLogin().then(() => setNotice('已重新同步'))}>
                立即同步
              </button>
              <button className="btn btn-sm" onClick={() => void signOut()}>退出登录</button>
              <button className="btn btn-sm" onClick={onClose}>关闭</button>
            </div>
          </>
        ) : (
          <>
            <p className="account-hint">
              登录后，自选股不再只存在这台浏览器里 —— 换手机、换电脑，登录同一手机号就能看到同一份。
              <br />
              <span className="account-sub">不登录也能照常用，只是数据只在本机。</span>
            </p>
            <label className="account-field">
              <span>手机号</span>
              <input
                type="tel"
                inputMode="numeric"
                placeholder="11 位手机号"
                value={phone}
                onChange={(e) => { setPhone(e.target.value.replace(/\D/g, '').slice(0, 11)); setError(''); }}
              />
            </label>
            <div className="account-row">
              <input
                type="text"
                inputMode="numeric"
                placeholder="验证码"
                value={code}
                onChange={(e) => { setCode(e.target.value.replace(/\D/g, '').slice(0, 6)); setError(''); }}
              />
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => void sendCode()}
                disabled={phase === 'sending' || phase === 'verifying'}
              >
                {phase === 'sending' ? '发送中…' : phase === 'code-sent' ? '重新发送' : '获取验证码'}
              </button>
            </div>
            {notice && <p className="account-ok">{notice}</p>}
            {error && <p className="account-err">{error}</p>}
            <div className="account-actions">
              <button
                className="btn btn-primary"
                onClick={() => void submit()}
                disabled={phase === 'verifying' || phase === 'sending'}
              >
                {phase === 'verifying' ? '登录中…' : '登录 / 注册'}
              </button>
              <button className="btn btn-sm" onClick={onClose}>以后再说</button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
