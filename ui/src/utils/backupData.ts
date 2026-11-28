import { beijingParts } from './tradingCalendar';

export const BACKUP_SCHEMA_VERSION = 1;
export const BACKUP_MAX_BYTES = 2 * 1024 * 1024; // 2MB 上限防异常大文件

/** 仅允许备份与恢复这些明确登记在本应用下的本机存储键（严禁写入未知或原型污染键） */
export const BACKUP_KEYS = [
  'stock-scanner-watchlist',
  'stock-scanner-watchlist-bak',
  'ss_watch_meta',
  'ss_watch_cleared',
  'ss_watch_removed',
  'ss_kline_range',
  'ss_risk_list',
  'ss_risk_rules',
  'ss_regime_override',
  'ss_capital_base',
  'ss_positions',
  'ss_trade_log',
  'ss_paper_account',
  'ss_recommend_logs',
  'ss_recommend_logs_bak',
  'ss_regime_hist_v1',
  'ss_call_auction_v1'
] as const;

export type BackupKey = (typeof BACKUP_KEYS)[number];

const BACKUP_KEY_SET = new Set<string>(BACKUP_KEYS);

const SCALAR_KEYS = new Set<string>([
  'ss_watch_cleared',
  'ss_kline_range',
  'ss_capital_base'
]);

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface BackupPayload {
  app: 'stockscope';
  version: number;
  exportedAt: string;
  exportedAtBjt: string;
  data: Partial<Record<BackupKey, string>>;
}

function formatBjtStamp(d: Date): string {
  const { year, month, date, hour, minute } = beijingParts(d);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${year}-${p(month)}-${p(date)} ${p(hour)}:${p(minute)}`;
}

export function exportLocalBackup(storage: Pick<StorageLike, 'getItem'>, now: Date = new Date()): BackupPayload {
  const data: Partial<Record<BackupKey, string>> = {};
  for (const key of BACKUP_KEYS) {
    try {
      const val = storage.getItem(key);
      if (val !== null) data[key] = val;
    } catch {
      /* 隐私模式或单键读取受限时跳过 */
    }
  }
  return {
    app: 'stockscope',
    version: BACKUP_SCHEMA_VERSION,
    exportedAt: now.toISOString(),
    exportedAtBjt: formatBjtStamp(now),
    data
  };
}

export function serializeBackup(payload: BackupPayload): string {
  return JSON.stringify(payload, null, 2);
}

export function backupFileName(now: Date = new Date()): string {
  const { ymd, hour, minute } = beijingParts(now);
  const p = (n: number) => String(n).padStart(2, '0');
  return `hezong-backup-${ymd}-${p(hour)}${p(minute)}.json`;
}

export type ParseBackupResult =
  | { ok: true; payload: BackupPayload; keyCount: number }
  | { ok: false; error: string };

function isValidKeyValue(key: BackupKey, val: string): boolean {
  if (key === 'ss_watch_cleared') return val === '1' || val === '0';
  if (key === 'ss_kline_range') {
    const n = Number(val);
    return Number.isInteger(n) && n > 0 && n <= 2000;
  }
  if (key === 'ss_capital_base') {
    const n = Number(val.replace(/[,，\s]/g, ''));
    return Number.isFinite(n) && n > 0;
  }
  if (SCALAR_KEYS.has(key)) return val.length > 0;
  try {
    const parsed = JSON.parse(val);
    return parsed !== undefined && (typeof parsed === 'object' || Array.isArray(parsed));
  } catch {
    return false;
  }
}

export function parseAndValidateBackup(rawText: string): ParseBackupResult {
  if (typeof rawText !== 'string' || !rawText.trim()) {
    return { ok: false, error: '备份文件为空' };
  }
  if (rawText.length > BACKUP_MAX_BYTES) {
    return { ok: false, error: '备份文件过大（超过 2MB 上限）' };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return { ok: false, error: '备份文件不是合法的 JSON 格式' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, error: '备份文件顶层结构无效' };
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.app !== 'stockscope') {
    return { ok: false, error: '非合纵量化备份文件（缺少 app=stockscope 标识）' };
  }
  if (obj.version !== BACKUP_SCHEMA_VERSION) {
    return { ok: false, error: `不支持的备份版本（version=${String(obj.version ?? '?')}）` };
  }
  if (!obj.data || typeof obj.data !== 'object' || Array.isArray(obj.data)) {
    return { ok: false, error: '备份文件缺少有效的 data 字段' };
  }

  const rawData = obj.data as Record<string, unknown>;
  const cleanData: Partial<Record<BackupKey, string>> = {};
  for (const key of BACKUP_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(rawData, key)) continue;
    const v = rawData[key];
    if (typeof v !== 'string' || !BACKUP_KEY_SET.has(key) || !isValidKeyValue(key, v)) {
      return { ok: false, error: `字段「${key}」内容格式无效，已中止导入` };
    }
    cleanData[key] = v;
  }

  const keyCount = Object.keys(cleanData).length;
  if (keyCount === 0) {
    return { ok: false, error: '备份文件中未包含可恢复的用户数据' };
  }

  return {
    ok: true,
    keyCount,
    payload: {
      app: 'stockscope',
      version: BACKUP_SCHEMA_VERSION,
      exportedAt: typeof obj.exportedAt === 'string' ? obj.exportedAt : '',
      exportedAtBjt: typeof obj.exportedAtBjt === 'string' ? obj.exportedAtBjt : '',
      data: cleanData
    }
  };
}

export function restoreLocalBackup(
  payload: BackupPayload,
  storage: StorageLike
): { ok: true; restoredKeys: BackupKey[] } | { ok: false; error: string } {
  const entries: [BackupKey, string][] = [];
  for (const key of BACKUP_KEYS) {
    const val = payload.data[key];
    if (typeof val === 'string' && isValidKeyValue(key, val)) {
      entries.push([key, val]);
    }
  }
  if (entries.length === 0) {
    return { ok: false, error: '没有可写入的有效字段' };
  }

  // 备份写前快照以便中途配额不足时回滚
  const previous = new Map<BackupKey, string | null>();
  for (const key of BACKUP_KEYS) {
    try {
      previous.set(key, storage.getItem(key));
    } catch {
      previous.set(key, null);
    }
  }

  const restoredKeys: BackupKey[] = [];
  try {
    for (const [key, val] of entries) {
      storage.setItem(key, val);
      restoredKeys.push(key);
    }
    // 同步双存储镜像键，保持自选与荐股记录容灾一致性
    if (payload.data['stock-scanner-watchlist'] && !payload.data['stock-scanner-watchlist-bak']) {
      storage.setItem('stock-scanner-watchlist-bak', payload.data['stock-scanner-watchlist']);
    }
    if (payload.data['ss_recommend_logs'] && !payload.data['ss_recommend_logs_bak']) {
      storage.setItem('ss_recommend_logs_bak', payload.data['ss_recommend_logs']);
    }
    if (payload.data.ss_capital_base) {
      storage.setItem('ss_capital_base_reset_20261102', '1');
    }
    return { ok: true, restoredKeys };
  } catch (e) {
    // 先删掉本次新增的键释放配额，再回滚原先就存在的键值
    for (const [key, oldVal] of previous) {
      if (oldVal !== null) continue;
      try {
        storage.removeItem(key);
      } catch {
        /* 尽力回滚 */
      }
    }
    for (const [key, oldVal] of previous) {
      if (oldVal === null) continue;
      try {
        storage.setItem(key, oldVal);
      } catch {
        /* 尽力回滚 */
      }
    }
    return { ok: false, error: '浏览器存储空间不足或写入受限：' + String((e as Error)?.message || e).slice(0, 60) };
  }
}
