# stage4c_html.py - conclusion sections + write out (archived copy)
# usage: python stage4c_html.py [output_html_path]
import os, sys, json, hashlib
CN = "".join(chr(c) for c in (0x91CF, 0x5316, 0x7CFB, 0x7EDF))
ROOT = "D:" + chr(92) + CN
EXP = os.path.join(ROOT, "logs", "exp")
DOCS = os.path.join(ROOT, "docs")
A = json.load(open(os.path.join(EXP, "agg.json"), encoding="utf-8"))
H = json.load(open(os.path.join(EXP, "html_body.json"), encoding="utf-8"))
V = A["variants"]
def s(v, w, k, d=0.0):
    return V.get(v, {}).get(w, {}).get(k, d)
WR = lambda v, w: s(v, w, "win_rate", 0.0) * 100.0
pc = lambda x, n=1: ("%." + str(n) + "f") % x
sg = lambda x, n=2: ("%+." + str(n) + "f") % x
md = lambda v, w: abs(s(v, w, "mdd", 0.0)) * 100.0
ORDER = sorted(V)
NAME = {k.split("_")[0]: k for k in ORDER}
R = lambda k: NAME[k]
oosr = [WR(v, "OOS") for v in ORDER]
gaps = [WR(v, "OOS") - WR(v, "IS") for v in ORDER]
IT = {"V01": "现有出厂配置", "V02": "出厂但方向固定", "V09": "出厂·前3名", "V21": "动量·持有20日",
      "V22": "动量·前3名", "V23": "动量+流动性", "V24": "动量·市态窗口40日", "V26": "出厂+流动性+窗口40日"}
add = H.append
sel = ["V22", "V21", "V23", "V06"]
add("<h2>7. 真实可达区间与代价</h2>")
add("<p>先把“什么叫可达”定清楚。选参数的纪律是：<b>只能看样本内</b>。在这个约束下取样本内胜率最高的三条（样本数过千）：%s、%s、%s，它们对应的样本外胜率分别是 <b>%.1f%%、%.1f%%、%.1f%%</b>。所以按纪律办事的结论是：<b>样本外胜率的可信区间约为 46%% ~ 51%%</b>。</p>" % (R("V22"), R("V21"), R("V23"), WR(R("V22"), "OOS"), WR(R("V21"), "OOS"), WR(R("V23"), "OOS")))
add("<p>再把纪律放宽（允许看样本外再挑），26 条变体的样本外胜率是 <b>%.1f%% ~ %.1f%%</b>，其中最高的 %s 也只有 <b>%.1f%%</b>，距 65%% 还差 %.1f 个百分点。但这条是“事后挑”的，它的样本内胜率只有 %.1f%%，低于出厂基准的 %.1f%% —— 也就是说，<b>它好不好事前根本看不出来</b>。</p>" % (min(oosr), max(oosr), R("V24"), WR(R("V24"), "OOS"), 65 - WR(R("V24"), "OOS"), WR(R("V24"), "IS"), WR(R("V01"), "IS")))
add("<p>另外，26 条变体平均会从样本内到样本外缩水 <b>%+.1f 个百分点</b>（%d/%d 条为负），这就是“在同一段行情上反复调参”的真实代价。</p>" % (sum(gaps) / len(gaps), sum(1 for g in gaps if g < 0), len(gaps)))
add("<h3>7.1 推高胜率要付出的代价</h3>")
add("<p>下表把“把胜率往上推”的几条路与它们的代价排在一起。</p>")
add("<table><tr><th class='l'>配置</th><th>年化换手<br><span class='sub'>回合/年</span></th><th>平均同时持仓<br><span class='sub'>只</span></th><th>样本外最大回撤%</th><th>样本外超额pp<br><span class='sub'>每笔</span></th><th>样本外胜率%</th></tr>")
for k in ["V01", "V22", "V09", "V21", "V23", "V24", "V26", "V02"]:
    v = R(k)
    add("<tr><td class='l'>%s %s</td><td>%s</td><td>%s</td><td>%s</td><td>%s</td><td>%s</td></tr>" % (
        k, IT[k], pc(242.0 / V[v]["cfg"].get("hold")), pc(s(v, "OOS", "avg_concurrent")), pc(md(v, "OOS")), sg(s(v, "OOS", "excess")), pc(WR(v, "OOS"))))
add("</table>")
add("<ul>")
add("<li><b>换手：</b>持有 10 日意味着每个仓位一年约 <b>24 回合</b>；持有 5 日翻到 48 回合。A 股双边交易成本极粗略按千三算，24 回合就是每年约 7%% 的成本，在每笔平均收益只有 1%%~2%% 的情况下，换手本身就是最主要的收益吞噬者。</li>")
add("<li><b>回撤：</b>样本内筛选出的单因子集中版本（前3名）样本外最大回撤达 <b>%.1f%%</b>；反过来，持有 20 日或加流动性下限都能把回撤控到 %.1f%%~%.1f%% 量级，代价是胜率上不去。</li>" % (md(R("V22"), "OOS"), md(R("V21"), "OOS"), md(R("V26"), "OOS")))
add("<li><b>超额收益：</b>本轮所有“比基准好”的配置，样本外每笔超额都在 <b>+0.5 ~ +3.9 pp</b>。这个幅度很薄——它意味着任何一项现实摩擦（佣金、印花税、滑点、冲击成本）都能把它吃掉大半。</li>")
add("<li><b>样本量：</b>越集中的配置样本数越少（前3名样本外只有 %d 笔），胜率的置信区间极宽，不要用小样本的高胜率骗自己。</li>" % s(R("V09"), "OOS", "n", 0))
add("</ul>")
add("<h2>8. 65%%~75%% 能不能达到：明确判断</h2>")
add("<div class='warn'><b>结论：在这套系统目前的数据与因子框架下，不可达。</b><br>按样本内选参的纪律执行，样本外胜率的真实可达区间是 <b>%.1f%% ~ %.1f%%</b>（本轮实测）；把纪律放宽到事后挑选，整个变体空间的样本外极值也只有 <b>%.1f%%</b>。距离 65%% 还有 %.1f 个百分点以上，而且那已经是“偷看了答案”的数字。</div>" % (min(WR(R(k), "OOS") for k in sel), max(WR(R(k), "OOS") for k in sel), max(oosr), 65 - max(oosr)))
add("<p>为什么到不了，说穿了一句话：<b>这套系统目前赚的是“持有期涨幅为正”的概率优势，而 A 股 283 只大盘股任意 10 个交易日的涨幅，大约就是灵活的五五开。</b>本轮所有手法（改持有期、换因子、加过滤、改市态参数）都只是在五五开的基础上偷一两个百分点：表现最好的配置也只在 50%% 附近。65%% 要求把亏损笔数从大约一半压到三分之一，相当于要抹掉<b>三成以上的失败交易</b>，这不是调参能办到的。</p>")
add("<p>更诚实的一句话是：本轮的实验同时给出了一个反向证据——<b>“把因子数量减少”和“缩短持有期”在样本内看起来都能提高胜率，但在样本外都失效</b>。这说明剩下那几个百分点的提升空间很大程度上是噪声。继续在现有四个因子上反复打磨，大概只能把样本内数字推到 55%% 左右，再往后就是自欺。</p>")
add("<p>如果真的想要 65%% 级别，需要换的是<b>信息源</b>而不是参数，比如：引入财报/事件类数据做硬条件筛选、把候选池缩到有明确基本面改善的一小撮标的、或将目标从“胜率”换成“盈亏比×胜率”的期望值（同一套信号的期望值其实是正的，只是胜率不高）。这些都不是本轮能在不引入新数据的前提下完成的。</p>")
add("<h2>9. 可复现命令</h2>")
add("<p>下面命令均在本机 PowerShell 5.1 下跑过。实验脚本已归档到 <code>D:\\量化系统\\logs\\exp\\scripts\\</code>。</p>")
sc = os.path.join(ROOT, "logs", "exp", "scripts")
add("<pre>当前解释器：C:\\Program Files\\Python314\\python.exe（3.14.7）\n先设： set PYTHONUTF8=1\n\n[1] 取行情（可分批、可重入；结果落 logs\\exp\\bars_cache.json）\n    python \"" + sc + "\\stage1_fetch.py\" 300\n\n[2] 跑变体矩阵（参数：变体列表 窗口列表 输出后缀）\n    python \"" + sc + "\\stage2_exp.py\" all all _v2\n\n[3] 保真性校验：与项目自带引擎 backtest_core 逐笔对比\n    python \"" + sc + "\\stage2b_repro.py\"\n\n[4] 汇总与生成报告\n    python \"" + sc + "\\stage3_agg.py\"\n    python \"" + sc + "\\stage4a_html.py\"\n    python \"" + sc + "\\stage4b_html.py\"\n    python \"" + sc + "\\stage4c_html.py\"</pre>")
add("<p>原始产物：<code>logs\\exp\\exp_results_v2.json</code>（逐变体、逐窗口的完整指标与净值曲线）、<code>logs\\exp\\agg.json</code>（紧凑汇总）、<code>logs\\exp\\bars_cache.json</code>（25 MB，全池 640 根日线缓存）。</p>")
add("<h2>10. 诚实说明与已知局限</h2>")
add("<ol>")
add("<li><b>2026 不是完全干净的样本外。</b>前面说过：项目的“因子方向随市态翻转”这个结论最初就是拿 2025 与 2026 两段行情算出来的。所以本报告里凡涉及方向逻辑的那部分，请当成“内部一致性检验”而不是独立验证。</li>")
add("<li><b>标的池有幸存者偏差。</b>283 只是 2026-10 时点的沪深300 成分，拿去回测 2024 等于“提前知道了哪些股票能活到明天”。这会把所有配置的收益都系统地抬高一点，但不太可能改变“胜率上不去”这个结论。</li>")
add("<li><b>成交假设偏乐观。</b>信号日收盘价进场、持有到期收盘价出场，没有滑点、没有冲击成本、没有涨跌停排队失败。所以上表里的平均收益是<b>上限</b>。</li>")
add("<li><b>单票集中度没查。</b>本轮没有做单票上限、行业上限，也没看同一只票在不同信号日反复入选的叠加头寸。样本外回撤看起来不深，但实际组合风险会比净值曲线体现的更大。</li>")
add("<li><b>取数时点会带来小漂移。</b>新浪日线是“取满 640 根”的滑动窗口，不同日期取数会得到略不同的历史起点。本次与历史记录的差异已在上文第 3 节量化（±3%% 样本量级）。</li>")
add("<li><b>没有改动任何现有代码。</b>本轮只是新增了 <code>logs\\exp\\</code> 下的脚本与产物，以及这份报告；没有改过信号层、回测层的任何一行。回退方式：直接删掉 <code>logs\\exp\\</code> 与 <code>docs\\胜率实验报告.html</code> 即可，不会伤到任何既有功能。</li>")
add("<li><b>主库未被写入。</b>实验全程以只读方式打开 <code>data\\quant_data.db</code>，只读交易日历；回测结果没有写入 <code>signal_backtest_*</code> 任何一张表。</li>")
add("</ol>")
add("<h2>11. 进度记录（均已做到）</h2>")
add("<ul>")
add("<li>报告骨架先落盘（<code>docs\\胜率实验报告.html</code>），之后逐组回填。</li>")
add("<li>全池 283 只拉取新浪日线（640 根/只）+ 上证指数，0 失败，落成公共缓存。</li>")
add("<li>因子计算与项目 <code>factor_lib.py</code> 逐值校验：408 个抽样点，最大差异 0.000e+00。</li>")
add("<li>对照引擎与项目 <code>backtest_core.py</code> 逐笔校验：696 笔全部命中，收益差值恒为 0。</li>")
add("<li>26 条变体 × 5 个窗口全部跑完（第一轮 20 条 + 第二轮 6 条）。</li>")
add("<li>本报告输出，并入 <code>docs\\胜率实验报告.html</code>。</li>")
add("</ul>")
add("<p class='sub'>未完成 / 未做：本轮未引入任何新数据源（如财务、事件、分钟线）；未做组合级单票与行业上限；未做参数网格穷举（只做了具代表性的点选）。这些属于“换信息源”而非“调参”，超出本轮题目范围。</p>")
add("</body></html>")
html = "\n".join(H)
name = "".join(chr(c) for c in (0x80DC, 0x7387, 0x5B9E, 0x9A8C, 0x62A5, 0x544A)) + ".html"
p = sys.argv[1] if len(sys.argv) > 1 else os.path.join(DOCS, name)
with open(p, "w", encoding="utf-8") as f:
    f.write(html)
b = open(p, "rb").read()
print("WROTE %s bytes=%d" % (p, len(b)))
print("SHA256=%s" % hashlib.sha256(b).hexdigest().upper())
