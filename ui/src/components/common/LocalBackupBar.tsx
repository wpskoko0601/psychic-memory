import { useRef, useState } from 'react';
import {
  backupFileName,
  exportLocalBackup,
  parseAndValidateBackup,
  restoreLocalBackup,
  serializeBackup,
  type BackupPayload
} from '../../utils/backupData';

interface PendingRestore {
  fileName: string;
  keyCount: number;
  payload: BackupPayload;
}

export function LocalBackupBar({ compact = false }: { compact?: boolean }) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [msg, setMsg] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);
  const [pending, setPending] = useState<PendingRestore | null>(null);

  const handleExport = () => {
    setPending(null);
    const now = new Date();
    const payload = exportLocalBackup(window.localStorage, now);
    const count = Object.keys(payload.data).length;
    if (count === 0) {
      setMsg({ kind: 'err', text: '暂无可导出的本机数据（自选、持仓、风控或日志为空）' });
      return;
    }
    try {
      const json = serializeBackup(payload);
      const blob = new Blob([json], { type: 'application/json;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = backupFileName(now);
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      setMsg({ kind: 'ok', text: `已导出 ${count} 项本机数据（JSON）` });
    } catch {
      setMsg({ kind: 'err', text: '浏览器限制文件下载，导出失败' });
    }
  };

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setMsg(null);
    try {
      const text = await file.text();
      const parsed = parseAndValidateBackup(text);
      if (!parsed.ok) {
        setPending(null);
        setMsg({ kind: 'err', text: parsed.error });
        return;
      }
      setPending({
        fileName: file.name,
        keyCount: parsed.keyCount,
        payload: parsed.payload
      });
    } catch {
      setPending(null);
      setMsg({ kind: 'err', text: '读取备份文件失败' });
    }
  };

  const confirmRestore = () => {
    if (!pending) return;
    const res = restoreLocalBackup(pending.payload, window.localStorage);
    if (!res.ok) {
      setMsg({ kind: 'err', text: res.error });
      return;
    }
    setPending(null);
    setMsg({ kind: 'ok', text: `已恢复 ${res.restoredKeys.length} 项本机数据，正在刷新页面…` });
    window.setTimeout(() => window.location.reload(), 450);
  };

  return (
    <div className={compact ? 'local-backup-bar compact' : 'local-backup-bar'}>
      <div className="local-backup-row">
        <span className="local-backup-label">
          本机数据备份（自选 / 持仓 / 风控 / 模拟仓 / 日志）
        </span>
        <div className="local-backup-actions">
          <button
            className="btn btn-sm"
            type="button"
            onClick={handleExport}
            aria-label="导出本机数据备份"
          >
            导出备份
          </button>
          <button
            className="btn btn-sm"
            type="button"
            onClick={() => inputRef.current?.click()}
            aria-label="导入本机数据备份"
          >
            导入恢复
          </button>
          <input
            ref={inputRef}
            type="file"
            accept="application/json,.json"
            onChange={handleFileChange}
            aria-label="选择本机备份 JSON 文件"
            hidden
          />
        </div>
      </div>

      {pending && (
        <div className="local-backup-confirm" role="alert">
          <span>
            准备覆盖恢复 <b>{pending.keyCount}</b> 项数据
            {pending.payload.exportedAtBjt ? `（备份于 ${pending.payload.exportedAtBjt}）` : ''}
          </span>
          <div className="local-backup-actions">
            <button className="btn btn-sm btn-primary" type="button" onClick={confirmRestore}>
              确认恢复
            </button>
            <button
              className="btn btn-sm"
              type="button"
              onClick={() => {
                setPending(null);
                setMsg(null);
              }}
            >
              取消
            </button>
          </div>
        </div>
      )}

      {msg && (
        <div className={msg.kind === 'err' ? 'local-backup-msg err' : 'local-backup-msg'} role="status">
          {msg.text}
        </div>
      )}
    </div>
  );
}
