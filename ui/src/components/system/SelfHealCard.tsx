/* 自愈状态卡（2026-12-12）：让「系统在自己修自己」这件事在页面上看得见。
 *
 * 数据来源：/api/caiyuan/self-heal（日更链 export_online_data.py 导出，只读）。
 * 四条线：自动迭代（含超时自动降级重试）、备份与异地副本、集成荐股成绩、扩池门槛进度。
 * 取不到 ⇒ 显示「暂无」，不拿旧数或本机状态顶替。
 */
import { useEffect, useState } from 'react';

interface SelfHeal {
  _meta?: { exportedAt?: string };
  iterate?: { state?: string; reason?: string; failed_at?: string; exit_code?: number; requested_at?: string } | null;
  recovery?: { event?: string; state?: string; from_n_iter?: number; to_n_iter?: number; updated_at?: string } | null;
  lastIterateOk?: string | null;
  backups?: { file: string; bytes: number; modifiedAt: string }[];
  gate?: { date?: string; passed?: number; failed?: string[]; allPassStreak?: number; needMoreDays?: number; summary?: string } | null;
  selection?: Record<string, { n_days: number; avg_excess: number; positive_days: number; latest: string }>;
}

const pct = (v: number) => (v >= 0 ? '+' : '') + (v * 100).toFixed(2) + '%';

export function SelfHealCard({ active }: { active?: boolean }) {
  const [d, setD] = useState<SelfHeal | null | undefined>(undefined);
  useEffect(() => {
    if (!active) return;
    let disposed = false;
    fetch('/api/caiyuan/self-heal', { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : null))
      .then((j) => {
        if (!disposed) setD(j);
      })
      .catch(() => {
        if (!disposed) setD(null);
      });
    return () => {
      disposed = true;
    };
  }, [active]);

  if (d === undefined) return null;
  const it = d?.iterate;
  const rec = d?.recovery;
  const gz = d?.backups?.find((b) => b.file.endsWith('.db.gz'));
  const sel5 = d?.selection?.['5'];
  const sel10 = d?.selection?.['10'];

  return (
    <div className="panel">
      <div className="panel-title">
        <span className="bar" />
        系统自愈状态
        <span style={{ marginLeft: 8, fontSize: 12, color: 'var(--text-faint)', fontWeight: 400 }}>每天自动核对，失败自动重试</span>
      </div>
      <div className="panel-desc" style={{ marginBottom: 8 }}>
        自动迭代超时后会自动减少参数候选重跑一次；失败后按短间隔自动重试，不再等一周。下面是最新一次实际状态，不是宣传语。
      </div>
      {!d ? (
        <div className="empty">
          <div className="big">◉</div>
          暂无 —— 服务器还没有导出自愈状态（日更完成后自动出现）。
        </div>
      ) : (
        <div className="verify-grid">
          <div className="verify-card">
            <div className="verify-title">自动迭代</div>
            <div className="verify-body">
              <div className="verify-row">
                <span>最近一次请求</span>
                <b>
                  {it ? (
                    <>
                      {it.state === 'failed' ? '失败，等待自动重试' : it.state === 'inflight' ? '执行中' : it.state ?? '已登记'}
                      <em className="tv-hint" style={{ marginLeft: 6 }}>{(it.failed_at || it.requested_at || '').replace('T', ' ')}</em>
                    </>
                  ) : (
                    '无待处理请求'
                  )}
                </b>
              </div>
              <div className="verify-row">
                <span>自动降级重试</span>
                <b>
                  {rec ? (
                    <>
                      {rec.state === 'succeeded' ? '重试成功' : rec.state === 'retrying' ? '正在重试' : '重试失败'}
                      <em className="tv-hint" style={{ marginLeft: 6 }}>
                        参数候选 {rec.from_n_iter} → {rec.to_n_iter} 组
                      </em>
                    </>
                  ) : (
                    '还没触发过'
                  )}
                </b>
              </div>
              <div className="verify-row">
                <span>最近一次成功迭代</span>
                <b>{d.lastIterateOk ? d.lastIterateOk.replace('T', ' ') : '暂无记录'}</b>
              </div>
              <div className="verify-note">
                失败只恢复旧模型，不会影响当天名单；换模型仍要满足前向记录门槛，不会因为自动重试而放宽。
              </div>
            </div>
          </div>
          <div className="verify-card">
            <div className="verify-title">备份 · 集成荐股成绩 · 扩池</div>
            <div className="verify-body">
              <div className="verify-row">
                <span>最新服务器备份</span>
                <b>{d.backups && d.backups[0] ? d.backups[0].file + '（' + d.backups[0].modifiedAt.replace('T', ' ') + '）' : '暂无'}</b>
              </div>
              <div className="verify-row">
                <span>异地副本压缩包</span>
                <b>{gz ? gz.file + '（' + (gz.bytes / 1048576).toFixed(0) + ' MB）' : '没有（异地副本拉取会找不到文件）'}</b>
              </div>
              <div className="verify-row">
                <span>集成荐股 · 5 日</span>
                <b>
                  {sel5 ? (
                    <>
                      {pct(sel5.avg_excess)}
                      <em className="tv-hint" style={{ marginLeft: 6 }}>
                        {sel5.n_days} 天结算，{sel5.positive_days} 天跑赢同池
                      </em>
                    </>
                  ) : (
                    '暂无（名单持有期未满）'
                  )}
                </b>
              </div>
              <div className="verify-row">
                <span>集成荐股 · 10 日</span>
                <b>
                  {sel10 ? (
                    <>
                      {pct(sel10.avg_excess)}
                      <em className="tv-hint" style={{ marginLeft: 6 }}>
                        {sel10.n_days} 天结算，{sel10.positive_days} 天跑赢同池
                      </em>
                    </>
                  ) : (
                    '暂无（名单持有期未满）'
                  )}
                </b>
              </div>
              <div className="verify-row">
                <span>全市场扩池门槛</span>
                <b>
                  {d.gate ? (
                    <>
                      {d.gate.passed}/9 项通过
                      <em className="tv-hint" style={{ marginLeft: 6 }}>
                        连续全过 {d.gate.allPassStreak ?? 0} 天，还需 {d.gate.needMoreDays ?? 5} 天
                      </em>
                    </>
                  ) : (
                    '暂无'
                  )}
                </b>
              </div>
              {d.gate?.failed && d.gate.failed.length > 0 && (
                <div className="verify-note">未过：{d.gate.failed.join('、')}</div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
