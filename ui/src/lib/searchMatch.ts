/** 股票「名称 / 代码」搜索匹配（唯一真源：全市场表 · 持仓录入 · AI 助手共用）
 *
 *  ⚠️ 为什么必须先去掉空格再比（2026-10-16 巡检实抓）：
 *   交易所简称里**带空格**的股票是真实存在的（000858 的简称就是「五 粮 液」）。
 *   原来三处各写一句 `s.name.includes(kw)`，用户输入「五粮液」→ 「五 粮 液」里找不到
 *   这串连续字符 ⇒ **搜不到自己的票**。那不是"数据里有个空格"，而是把数据格式变成了功能故障。
 *
 *  ⚠️ 判据只管"能不能搜到"，不管展示：表格里照旧按行情源原样显示简称（与其它行情软件一致），
 *   不擅自改用户看到的股票名。 */
export interface NameCodeLike {
  code?: string | null;
  name?: string | null;
}

/** 去空白 + 转小写（空值返回空串，不抛错） */
export function flatName(s: unknown): string {
  return String(s ?? '').replace(/\s+/g, '').toLowerCase();
}

/** 关键词是否命中这只票（代码或名称任一命中即可；关键词为空 = 不过滤） */
export function matchKeyword(x: NameCodeLike, kw: string): boolean {
  const k = flatName(kw);
  if (k === '') return true;
  return flatName(x.code).includes(k) || flatName(x.name).includes(k);
}
