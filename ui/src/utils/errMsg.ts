/**
 * 把 unknown 类型的异常值转成人读的消息（any 收敛用，2026-10-23）。
 * TS4.4+ catch 变量默认 unknown，各处 `catch (e) { ... errMsg(e) }` 统一走这里。
 */
export function errMsg(e: unknown): string {
  if (e instanceof Error) return e.message;
  if (typeof e === 'string') return e;
  try {
    const s = JSON.stringify(e);
    if (s && s !== '{}') return s;
  } catch { /* 循环引用等，落 String */ }
  return String(e);
}
