import { createRoot } from 'react-dom/client';
import App from './App';
/* 样式按功能域拆分（卡117，docs/模块化方案.md）。
 * 顺序敏感：base 必须最前（:root 变量 / 元素标签）；域文件之间无同选择器
 * 交叉（切片器已用并查集保证：同选择器全部规则在同一文件内、文件内按原序），
 * 故 import 顺序不影响渲染等价性 —— 切片脚本 scripts/_css_split.py 四重校验：
 * 解析无损重建 / 跨文件同选择器=0 / 字符守恒=0 / 同域内相对顺序保持。 */
/* 2026-10-28 · 设计语言 v2 落地（W1）
 * tokens.css 必须最前：只定义新的 --surface / --t1 / --fs-* 等变量，**不覆盖任何旧选择器**，
 *   所以即使还没迁移页面，引入它也不改变现有渲染（可安全共存、逐页替换）。
 * primitives.css 必须最后：全是 .v2-* 新类，与旧 .card/.btn/.chip 零交集，
 *   放最后是为了不被 pro/refine095 的通用规则压住（它们压不住新类，但顺序更直观）。
 * 迁移方式：页面根节点加 className="v2-scope"，并把内部 className 换成 .v2-*。 */
import './styles/tokens.css';
import './styles/base.css';
import './styles/market.css';
import './styles/pick.css';
import './styles/kline.css';
import './styles/portfolio.css';
import './styles/risk.css';
import './styles/ai.css';
import './styles/system.css';
import './styles/common.css';
/* 2026-10-31 数据管道（DataPipeline）：替换原 data-flow 带，独立文件只管 .dp-* 类。 */
import './styles/pipeline.css';
/* 任务卡095 · 全站 UI 规范化重写：必须最后加载（靠源顺序 + html[data-rf095]
 * 特异性压过旧规则，全文件零 !important）。开关逻辑见 common/Header.tsx。 */
import './styles/refine095.css';
/* 2026-10-27 专业版视觉层：最后加载，统一壳/卡片/侧栏/表格/动效。 */
import './styles/pro.css';
import './styles/pro-enhance.css';
/* v2 原语（.v2-card / .v2-tbl / .v2-btn / .v2-state …）—— 只被迁移后的页面使用。 */
import './styles/primitives.css';
/* 2026-10-28 · v2 外壳（顶栏/侧栏/内容区/移动标签条 + 收盘冻结态），作用域 html[data-v2]。 */
import './styles/shell.css';
/* 2026-10-28 · 页面级 v2 样式（W2 起逐页增加；作用域 html[data-v2] .<page>）。 */
import './styles/pages/overview.css';
import './styles/pages/library.css';
import './styles/pages/sector.css';
import './styles/pages/watch.css';
import './styles/pages/recommend.css';
import './styles/pages/risk.css';
import './styles/pages/position.css';
import './styles/pages/ledger.css';
import { applyRefine095 } from './components/common/Header';

/* 视觉层初始化：2026-10-27 起 data-rf095 恒存在（页面开关已撤，见 common/Header.tsx） */
applyRefine095();

createRoot(document.getElementById('root')!).render(<App />);
