import { describe, expect, it } from 'vitest';
import {
  BACKUP_MAX_BYTES,
  BACKUP_SCHEMA_VERSION,
  backupFileName,
  exportLocalBackup,
  parseAndValidateBackup,
  restoreLocalBackup,
  serializeBackup,
  type StorageLike
} from './backupData';

function createMemStorage(initial: Record<string, string> = {}): StorageLike & { dump(): Record<string, string> } {
  const m = new Map<string, string>(Object.entries(initial));
  return {
    getItem: (k) => m.get(k) ?? null,
    setItem: (k, v) => void m.set(k, v),
    removeItem: (k) => void m.delete(k),
    dump: () => Object.fromEntries(m.entries())
  };
}

describe('backupData export/validate/restore', () => {
  it('exports only whitelisted keys with UTC+8 timestamp metadata', () => {
    const store = createMemStorage({
      'stock-scanner-watchlist': '["600519","000001"]',
      ss_positions: '[{"code":"600519","cost":1700,"shares":100}]',
      ss_capital_base: '250000',
      unrelated_third_party_key: 'should-not-export'
    });
    const fixed = new Date('2026-11-27T16:30:00.000Z'); // 2026-11-28 00:30 BJT
    const payload = exportLocalBackup(store, fixed);

    expect(payload.app).toBe('stockscope');
    expect(payload.version).toBe(BACKUP_SCHEMA_VERSION);
    expect(payload.exportedAtBjt).toBe('2026-11-28 00:30');
    expect(backupFileName(fixed)).toBe('hezong-backup-2026-11-28-0030.json');
    expect(payload.data['stock-scanner-watchlist']).toBe('["600519","000001"]');
    expect(payload.data.ss_positions).toContain('600519');
    expect(payload.data.ss_capital_base).toBe('250000');
    expect((payload.data as Record<string, unknown>).unrelated_third_party_key).toBeUndefined();
  });

  it('rejects malformed, wrong-app, oversized, or corrupted field backups', () => {
    expect(parseAndValidateBackup('').ok).toBe(false);
    expect(parseAndValidateBackup('{not json').ok).toBe(false);
    expect(parseAndValidateBackup('[]').ok).toBe(false);
    expect(parseAndValidateBackup(JSON.stringify({ app: 'other', version: 1, data: { ss_capital_base: '200000' } })).ok).toBe(false);
    expect(parseAndValidateBackup(JSON.stringify({ app: 'stockscope', version: 99, data: { ss_capital_base: '200000' } })).ok).toBe(false);
    expect(parseAndValidateBackup(JSON.stringify({ app: 'stockscope', version: 1, data: {} })).ok).toBe(false);
    expect(parseAndValidateBackup(JSON.stringify({ app: 'stockscope', version: 1, data: { ss_positions: '{broken-json' } })).ok).toBe(false);
    expect(parseAndValidateBackup(JSON.stringify({ app: 'stockscope', version: 1, data: { ss_capital_base: '-5' } })).ok).toBe(false);
    expect(parseAndValidateBackup('x'.repeat(BACKUP_MAX_BYTES + 1)).ok).toBe(false);
  });

  it('filters unknown keys on import and mirrors watchlist/recommend backup keys on restore', () => {
    const raw = JSON.stringify({
      app: 'stockscope',
      version: 1,
      exportedAt: '2026-11-27T16:30:00.000Z',
      exportedAtBjt: '2026-11-28 00:30',
      data: {
        'stock-scanner-watchlist': '["600519"]',
        ss_recommend_logs: '[{"id":"1","time":1,"items":[]}]',
        ss_capital_base: '300000',
        __proto__: '{"polluted":true}',
        evil_unknown_key: 'bad'
      }
    });
    const parsed = parseAndValidateBackup(raw);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.keyCount).toBe(3);

    const target = createMemStorage({ ss_capital_base: '200000' });
    const res = restoreLocalBackup(parsed.payload, target);
    expect(res.ok).toBe(true);
    const dumped = target.dump();
    expect(dumped['stock-scanner-watchlist']).toBe('["600519"]');
    expect(dumped['stock-scanner-watchlist-bak']).toBe('["600519"]');
    expect(dumped.ss_recommend_logs_bak).toBe('[{"id":"1","time":1,"items":[]}]');
    expect(dumped.evil_unknown_key).toBeUndefined();
    expect(dumped.ss_capital_base).toBe('300000');
    expect(dumped.ss_capital_base_reset_20261102).toBe('1');

    // Round-trip serialization
    const serialized = serializeBackup(exportLocalBackup(target));
    const reparsed = parseAndValidateBackup(serialized);
    expect(reparsed.ok).toBe(true);
  });

  it('rolls back partial writes if storage throws mid-restore', () => {
    const backing = new Map<string, string>([['ss_capital_base', '200000']]);
    const flakyStorage: StorageLike = {
      getItem: (k) => backing.get(k) ?? null,
      setItem: (k, v) => {
        if (k === 'ss_positions') throw new Error('QuotaExceededError');
        backing.set(k, v);
      },
      removeItem: (k) => void backing.delete(k)
    };
    const parsed = parseAndValidateBackup(
      JSON.stringify({
        app: 'stockscope',
        version: 1,
        data: { ss_capital_base: '350000', ss_positions: '[]' }
      })
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const res = restoreLocalBackup(parsed.payload, flakyStorage);
    expect(res.ok).toBe(false);
    expect(backing.get('ss_capital_base')).toBe('200000');
  });
});
