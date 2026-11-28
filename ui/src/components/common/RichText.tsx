/**
 * RichText.tsx —— 把数据层里写的极简 markdown（只认 `**加粗**` 与 `` `代码` ``）渲染成人看的字。
 *
 * 【为什么需要它（卡111 P0-5）】
 *   因子台账的判决文字是从 `factorLibrary.ts` / `FACTOR-REGISTRY.md` **照抄**来的，
 *   原文里带 `**PB>8 剔除**` 这类强调标记 —— 直接当纯文本渲染，用户就会在屏幕上
 *   看到一串星号（「**PB>8剔除**」）。这不是排版瑕疵，是"没渲染"。
 *
 * 【为什么不用 dangerouslySetInnerHTML】
 *   这些字符串来自数据文件，将来可能混进 `<`、`&`；走 HTML 注入就等于把渲染安全
 *   交给数据。这里只做**片段切分**：星号对之间包 `<strong>`、反引号之间包 `<code>`，
 *   其余一律按文本节点渲染，React 自己转义。
 *
 * 【只认这两种标记】加粗与行内代码。项目里没有别的 markdown 语法，
 *   多写一种解析就等于造一套半吊子 markdown 引擎（以后一定对不上原文）。
 */
import { type ReactNode } from 'react';

/** 按 `**` 切段：奇数段加粗；段内再按反引号切出 `<code>` */
function renderInline(text: string, keyPrefix: string): ReactNode[] {
  const out: ReactNode[] = [];
  const parts = String(text ?? '').split('**');
  parts.forEach((part, i) => {
    if (!part) return;
    const bold = i % 2 === 1;
    const chunks = part.split('`');
    const inner: ReactNode[] = chunks.map((c, j) =>
      j % 2 === 1 ? <code key={keyPrefix + i + '-' + j}>{c}</code> : c
    );
    out.push(bold ? <strong key={keyPrefix + i}>{inner}</strong> : <span key={keyPrefix + i}>{inner}</span>);
  });
  return out;
}

export function Md({ text }: { text: string }) {
  /* 没有标记就走纯文本（绝大多数行是这种，避免多包一层 span） */
  if (!text || (text.indexOf('**') < 0 && text.indexOf('`') < 0)) return <>{text}</>;
  return <>{renderInline(text, 'md')}</>;
}
