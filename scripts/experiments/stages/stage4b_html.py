# stage4b_html.py - head, cards, design, table, charts, group analysis (archived copy)
import os, json, datetime
CN = "".join(chr(c) for c in (0x91CF, 0x5316, 0x7CFB, 0x7EDF))
ROOT = "D:" + chr(92) + CN
EXP = os.path.join(ROOT, "logs", "exp")
A = json.load(open(os.path.join(EXP, "agg.json"), encoding="utf-8"))
P = json.load(open(os.path.join(EXP, "html_parts.json"), encoding="utf-8"))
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
IT = {"V01": "现有出厂配置", "V02": "出厂但方向固定", "V03": "出厂·持有5日", "V04": "出厂·持有20日",
      "V05": "4因子固定·持有20日", "V06": "只用动量", "V07": "动量+均线", "V08": "动量+均线固定方向",
      "V09": "出厂·前3名", "V10": "出厂·前10名", "V11": "出厂+趋势过滤", "V12": "出厂+波动率过滤",
      "V13": "出厂+流动性下限", "V14": "出厂+趋势+流动性", "V15": "市态窗口10日", "V16": "市态窗口40日",
      "V17": "市态加±1%死区", "V18": "不做可成交过滤", "V19": "去掉波动因子", "V20": "只用动量·固定",
      "V21": "动量·持有20日", "V22": "动量·前3名", "V23": "动量+流动性", "V24": "动量·市态窗口40日",
      "V25": "动量+均线·持有20日", "V26": "出厂+流动性+窗口40日"}
rows = []
for v in ORDER:
    c = V[v]["cfg"]
    f = "+".join(x[0] for x in c.get("factors", []))
    dm = "自适应" if c.get("dir_mode") == "adaptive" else "固定"
    ft = ",".join(c.get("filters", [])) or "—"
    rows.append("<tr><td class='l'><b>%s</b> %s</td><td>%s</td><td>%s</td><td class='l'>%s</td><td>%s</td><td class='l'>%s</td><td>%s</td><td class='hl'>%s</td><td>%s</td><td>%s</td><td class='hl'>%s</td><td>%s</td><td>%s</td><td>%s</td><td>%d</td></tr>" % (
        v.split("_")[0], IT[v.split("_")[0]], c.get("hold"), c.get("top_n"), f, dm, ft, pc(242.0 / c.get("hold")),
        pc(WR(v, "IS")), sg(s(v, "IS", "avg")), sg(s(v, "IS", "excess")),
        pc(WR(v, "OOS")), sg(s(v, "OOS", "avg")), sg(s(v, "OOS", "excess")), pc(md(v, "OOS")), s(v, "OOS", "n", 0)))
table = "\n".join(rows)
isb = max(ORDER, key=lambda v: WR(v, "IS"))
oosb = max(ORDER, key=lambda v: WR(v, "OOS"))
oosr = [WR(v, "OOS") for v in ORDER]
gaps = [WR(v, "OOS") - WR(v, "IS") for v in ORDER]
now = datetime.datetime.now().strftime("%Y-%m-%d %H:%M")
CSS = "body{font-family:-apple-system,Segoe UI,Microsoft YaHei,sans-serif;line-height:1.8;max-width:1040px;margin:0 auto;padding:24px 20px 90px;color:#1f2328;background:#fff}h1{font-size:26px;border-bottom:3px solid #1f6feb;padding-bottom:10px}h2{font-size:20px;margin-top:40px;border-left:5px solid #1f6feb;padding-left:10px}h3{font-size:16px;margin-top:22px}table{border-collapse:collapse;width:100%;font-size:12.5px;margin:12px 0}th,td{border:1px solid #d0d7de;padding:5px 7px;text-align:right}th{background:#f6f8fa;text-align:center;position:sticky;top:0}td.l,th.l{text-align:left}td.hl{font-weight:700;color:#1a7f37}.sub{color:#57606a;font-size:11px}.note{background:#fff8c5;border:1px solid #d4a72c;padding:10px 14px;border-radius:6px;margin:14px 0}.warn{background:#ffebe9;border:1px solid #cf222e;padding:10px 14px;border-radius:6px;margin:14px 0}.ok{background:#dafbe1;border:1px solid #1a7f37;padding:10px 14px;border-radius:6px;margin:14px 0}code{background:#f6f8fa;padding:2px 5px;border-radius:4px;font-size:12px}pre{background:#f6f8fa;padding:12px;border-radius:6px;overflow-x:auto;font-size:12px}details{margin:10px 0;border:1px solid #d0d7de;border-radius:6px;padding:8px 12px}summary{cursor:pointer;font-weight:600}.cards{display:flex;flex-wrap:wrap;gap:10px;margin:16px 0}.card{flex:1 1 190px;border:1px solid #d0d7de;border-radius:8px;padding:10px 12px;background:#f6f8fa}.card b{display:block;font-size:22px;color:#1f6feb}.scroll{overflow-x:auto}"
H = []
add = H.append
add("<!DOCTYPE html>\n<html lang='zh-CN'>\n<head>\n<meta charset='utf-8'>")
add("<meta name='viewport' content='width=device-width, initial-scale=1'>")
add("<title>量化系统 · 胜率提升实验报告（样本内/样本外对照）</title>")
add("<meta name='description' content='在 D:\\量化系统 上做的一轮胜率对比实验报告：以 2024-04~2025-12 为样本内、2026 为样本外，对持有期、因子组合、因子方向、过滤条件、选股数量、市态判定参数共 26 条变体做对照。结论：现有数据与因子框架下样本外胜率真实可达区间约 46%~50%，用户期望的 65%~75% 不可达；代价是换手抬高与回撤放大。全文附参数、口径与可复现命令。'>")
add("<style>" + CSS + "</style></head><body>")
add("<h1>量化系统 · 胜率提升实验报告</h1>")
add("<p>生成时间：%s ｜ 主机：ZJZL-20241031PJ ｜ 项目根：<code>D:\\量化系统</code> ｜ 本轮共 %d 条变体</p>" % (now, len(ORDER)))
add("<div class='cards'>")
add("<div class='card'>样本外胜率可达区间<b>%.1f%% ~ %.1f%%</b><span class='sub'>26 条变体的样本外极值</span></div>" % (min(oosr), max(oosr)))
add("<div class='card'>样本内选参的最优<b>%.1f%% → 样本外 %.1f%%</b><span class='sub'>%s</span></div>" % (WR(isb, "IS"), WR(isb, "OOS"), isb.split("_")[0]))
add("<div class='card'>样本外最优（事后挑选）<b>%.1f%%</b><span class='sub'>%s</span></div>" % (WR(oosb, "OOS"), oosb.split("_")[0]))
add("<div class='card'>平均样本内外缩水<b>%+.1f 个百分点</b><span class='sub'>26 条变体均值</span></div>" % (sum(gaps) / len(gaps)))
add("<div class='card'>目标 65%%~75%%<b>不可达</b><span class='sub'>本轮所有配置均未接近</span></div>")
add("</div>")
add("<div class='warn'><b>一句话结论：</b>在这套系统目前的数据与因子框架下，胜率做不到 65%%~75%%。如果严格按「只用样本内选参数」的纪律，样本外胜率的天花板在 <b>%.1f%%</b> 左右；就算把家往好的方向放宽（用事后挑选），26 条变体里最高也只到 <b>%.1f%%</b>。真正稳定的收益来源是“方向逻辑（市场状态自适应）”而不是调参：把它关掉，样本外胜率从 %.1f%% 直接掉到 %.1f%%。</div>" % (
    min(WR(R(k), "OOS") for k in ["V21", "V23", "V25", "V06"]), WR(oosb, "OOS"), WR("V01_base_adaptive_h10_t5", "OOS"), WR("V02_base_fixed_h10_t5", "OOS")))
add("<h2>1. 这次要回答的问题</h2>")
add("<p>用户对这套选股系统的期望是胜率 <b>65%%~75%%</b>，而系统目前的实测水平大约是 47%%~51%%。本轮不再笼统地“再调调看”，而是把能想到的几个旋钮全部摆出来做一组带样本内/样本外切分的对照实验，回答三个问题：</p>")
add("<ol><li>胜率实际能推到多少？（不是“最高能碰到多少”，而是“换一段没见过的行情还能站全多少”）</li>")
add("<li>推上去的代价是什么？（换手、回撤、超额收益）</li>")
add("<li>65%%~75%% 到底能不能达到？不能就直说。</li></ol>")
add("<h2>2. 实验设计与防过拟合纪律</h2>")
add("<h3>2.1 样本怎么切</h3>")
add("<table><tr><th class='l'>窗口</th><th>起</th><th>止</th><th>交易日数</th><th class='l'>用途</th></tr>")
add("<tr><td class='l'>样本内 IS</td><td>2024-04-01</td><td>2025-12-31</td><td>%d</td><td class='l'>只在这段上看数字、选参数</td></tr>" % A["windows"]["IS"]["days"])
add("<tr><td class='l'>— 前半 IS_EARLY</td><td>2024-04-01</td><td>2025-06-30</td><td>%d</td><td class='l'>看样本内自身稳不稳定</td></tr>" % A["windows"]["IS_EARLY"]["days"])
add("<tr><td class='l'>— 后半 IS_LATE</td><td>2025-07-01</td><td>2025-12-31</td><td>%d</td><td class='l'>同上</td></tr>" % A["windows"]["IS_LATE"]["days"])
add("<tr><td class='l'>样本外 OOS</td><td>2026-01-02</td><td>2026-09-30</td><td>%d</td><td class='l'><b>验证段</b>，调参阶段不看</td></tr>" % A["windows"]["OOS"]["days"])
add("<tr><td class='l'>— 其中的下跌段</td><td>2026-03-02</td><td>2026-09-30</td><td>%d</td><td class='l'>与既有回测口径对齐，用做校准</td></tr>" % A["windows"]["REPRO"]["days"])
add("</table>")
add("<p>为什么这么切：样本内要盖住一段上涨（2024 下半年到 2025）和一段调整（2025 春），这样“方向逻辑”才有足够的市场状态变化可以学；样本外固定为 2026 全头九个月，含先稳后跌两种状态，不允许回头调参。</p>")
add("<div class='note'><b>必须坦白的一点：</b>本次实验之前，项目已经拿 2025 和 2026 两段行情算过因子 IC，并据此得出了“因子方向随市场状态翻转”这个结论。所以对“市场状态自适应”这个设计而言，<b>2026 并不是完全干净的样本外</b>。本报告的处理方式是：从设定到执行的一切参数选择都只在样本内做；同时在结论里把“方向逻辑”这个已知的知识来源单独标出来，并把“固定方向”作为对照组一并跑，读者可以自己判断自适应到底贡献了多少。</div>")
add("<h3>2.2 口径与数据</h3>")
add("<ul><li>标的池：<code>data\\hs300_pool.txt</code> 的 283 只（沪深300 成分，已剔除科创板与北交所）——和既有回测同一只池子。</li>")
add("<li>行情：新浪日线裸 HTTP，逐只拉满 640 根（卡 2023-11-01 ~ 2026-09-30），落成一份公共缓存，所有变体共用同一份价格数据。280/283 只取到 2026-09-30 最后一天，3 只尾日偏早或明显异常（600907 / 000540 / 600147）。</li>")
add("<li>持有期收益：信号日收盘价 → 持有 N 个交易日后的收盘价；停牌按标的自己的 K 线跳过一个交易日，不用自然日推算。</li>")
add("<li>基准：上证指数（sh000001）同持有期的滚动收益，均值取在同一批信号日上，保证与策略口径对等。</li>")
add("<li>可成交过滤：直接用信号层现成的 <code>tradability.py</code>（停牌 / 涨停 / 一字板 / 跌停 / 无行情）。</li></ul>")
add("<h3>2.3 这轮做了什么来防自欺</h3>")
add("<ol><li><b>先落报告文件再跑实验。</b>报告骨架在开工第一件事就写进了 <code>docs\\胜率实验报告.html</code>，全部数字后续回填，中途断掉也不至于全丢。</li>")
add("<li><b>引擎保真性校验。</b>实验用了一个自建的对照引擎，第一步就是证明它和项目已有的 <code>backtest_core.py</code> 完全一致：同一份缓存、同一个窗口跑两套引擎，逐笔比对 <b>696 笔全部命中，收益差值恒为 0</b>。做不到这一点，下面的比较就不可信。</li>")
add("<li><b>样本内选参、样本外只报数。</b>第二轮那 6 条变体的选择依据全部写在样本内数据上。</li>")
add("<li><b>主库只读。</b>实验全程用 <code>?mode=ro</code> 打开 <code>data\\quant_data.db</code>，只读交易日历，不写一行。所有产物落在 <code>logs\\exp\\</code>。</li></ol>")
add("<h2>3. 起点校准：既有数字与本次重取差多少</h2>")
add("<p>库里既有的“状态自适应”回测（2026-03-02~09-30、持有10日、前5名）报的是：样本 668 笔、胜率 <b>47.3%%</b>、平均 +0.63%%。本次用同一口径、同一只池子重取行情后跑出来是：样本 650 笔、胜率 <b>46.8%%</b>、平均 +0.53%%。</p>")
add("<p>差别来自取数，不是代码。翻库发现那条既有记录的 <code>pool_size</code> 是 <b>281</b>（当时有 2 只没取到行情），本次是 283。池子差两只，排名就会整体错位，样本数落在 ±3%% 内属正常漂移。结论上不影响判断，但对外报数时应以本次同源重取的结果为准。</p>")
add("<h2>4. 每条变体的参数与结果（样本内 / 样本外双列）</h2>")
add("<p>下表的每一行都可复现：持有天数、前 N 名、因子组合、方向模式、过滤条件、年化换手都写明，最后两列是样本内 / 样本外胜率。年化换手 = 242 / 持有天数，即每个仓位一年完整换手的次数。</p>")
add("<div class='scroll'><table><tr><th class='l'>变体</th><th>持有日</th><th>前N</th><th class='l'>因子</th><th>方向</th><th class='l'>过滤</th><th>年化换手</th><th>IS胜率%</th><th>IS平均%</th><th>IS超额pp</th><th>OOS胜率%</th><th>OOS平均%</th><th>OOS超额pp</th><th>OOS回撤%</th><th>OOS样本</th></tr>")
add(table)
add("</table></div>")
add("<p class='sub'>注：“平均”是每笔持有期收益的平均值；“超额”是每笔平均收益减去同期大盘同持有期的滚动收益；“回撤”是用每日净值（按同期持仓等权合成）算出的最大回撤。颜色标记：绿字为两个关键列。</p>")
add("<h2>5. 分组看图</h2>")
add("<h3>5.1 样本内 vs 样本外：散点</h3>")
add("<p>每个点是一个变体（横轴样本内、纵轴样本外）。点在红色虚线上方说明样本外比样本内更好，下方反之。可见绝大多数点落在虚线<b>下方</b>——这就是调参型提升的典型形态。</p>")
add(P["scatter"])
add("<h3>5.2 关键变体的胜率对照</h3>")
add(P["bars"])
add("<h3>5.3 样本外净值曲线（2026-01-02 ~ 2026-09-30）</h3>")
add(P["oos"])
add("<h3>5.4 样本内净值曲线（2024-04-01 ~ 2025-12-31）</h3>")
add(P["is"])
add("<h2>6. 分组解读</h2>")
def blk(t):
    add("<h3>" + t + "</h3>")
def kv(v):
    return "%s（IS %.1f%% / OOS %.1f%%）" % (v.split("_")[0], WR(v, "IS"), WR(v, "OOS"))
blk("6.1 方向逻辑：本轮最大的一项")
add("<p>关掉市场状态自适应、回到固定因子方向后：%s 对 %s。样本外差 <b>%.1f 个百分点</b>，样本内差 %.1f 个百分点。再用单因子交叉验一次：%s 对 %s（差 %.1f pp）。四次对比方向一致——<b>方向逻辑是这套框架里真正有用的东西，且它不可用调参替代。</b></p>" % (kv(R("V01")), kv(R("V02")), WR(R("V01"), "OOS") - WR(R("V02"), "OOS"), WR(R("V01"), "IS") - WR(R("V02"), "IS"), kv(R("V06")), kv(R("V20")), WR(R("V06"), "OOS") - WR(R("V20"), "OOS")))
blk("6.2 持有期：拉长能提高胜率，但主要是样本内")
add("<p>%s ✓ %s ✓ %s。样本内看，持有期越长胜率越高（5日 → 10日 → 20日：%.1f%% → %.1f%% → %.1f%%）；样本外这个规律明显减弱（%.1f%% → %.1f%% → %.1f%%）。但持有20日的<b>每笔平均收益与超额收益反而更厚</b>（样本外 +%.2f%%、超额 %+.2f pp），同时换手从 24.2 回合/年降到 12.1。</p>" % (kv(R("V03")), kv(R("V01")), kv(R("V04")), WR(R("V03"), "IS"), WR(R("V01"), "IS"), WR(R("V04"), "IS"), WR(R("V03"), "OOS"), WR(R("V01"), "OOS"), WR(R("V04"), "OOS"), s(R("V04"), "OOS", "avg"), s(R("V04"), "OOS", "excess")))
blk("6.3 因子组合：因子越少，胜率反而越高")
add("<p>把四个因子减到两个再减到一个，样本内胜率单调上升：四因子 %.1f%% → 动量+均线 %.1f%% → 单用动量 %.1f%%；样本外同样成立：%.1f%% → %.1f%% → %.1f%%。</p>" % (WR(R("V01"), "IS"), WR(R("V07"), "IS"), WR(R("V06"), "IS"), WR(R("V01"), "OOS"), WR(R("V07"), "OOS"), WR(R("V06"), "OOS")))
add("<p>原因是量能比与年化波动这两个低权重因子在横街上基本是噪声，它们把得分的排序拉平了。但也不要矫柉过正：单独把<b>年化波动</b>去掉（%s）后，样本内几乎不变（%.1f%% vs %.1f%%），样本外却从 %.1f%% 掉到 %.1f%%——一个因子在样本内看不出作用，不代表它在样本外没用（反之亦然）。这也正是“单看一段行情调因子”不可靠的原因。</p>" % (kv(R("V19")), WR(R("V19"), "IS"), WR(R("V01"), "IS"), WR(R("V01"), "OOS"), WR(R("V19"), "OOS")))
blk("6.4 过滤条件：小有帮助，不改变格局")
add("<p>三种过滤单独加：趋势 %s、波动率上限 %s、流动性下限 %s。相对基准 %s，只有<b>流动性下限</b>在样本外是实打实的提升（+%.1f pp），趋势过滤几乎无差别，波动率过滤反而变差。<b>流动性下限的价值不在胜率，而在超额收益</b>（样本外超额 %+.2f pp 对基准的 %+.2f pp）。</p>" % (kv(R("V11")), kv(R("V12")), kv(R("V13")), kv(R("V01")), WR(R("V13"), "OOS") - WR(R("V01"), "OOS"), s(R("V13"), "OOS", "excess"), s(R("V01"), "OOS", "excess")))
blk("6.5 选股数量：越集中样本外越差")
add("<p>前 3 名 %s、前 5 名 %s、前 10 名 %s。样本内前3名胜率最高（%.1f%%）看着很诱人，但那是因为它样本数只有其他的一半、噪声更大；到样本外直接翻车（%.1f%%）且回撤最大（%.1f%%）。<b>这就是“窄样本调参”的典型形态。</b></p>" % (kv(R("V09")), kv(R("V01")), kv(R("V10")), WR(R("V09"), "IS"), WR(R("V09"), "OOS"), md(R("V09"), "OOS")))
blk("6.6 市态判定参数：影响比预期大")
add("<p>把判定窗口从 20 日改成 10 日 %s、改成 40 日 %s；加 ±1%% 死区 %s。窗口 40 日在样本外明显更好（胜率与超额都更高、回撤更小），但在样本内并不占优——这是<b>样本内外不一致</b>的一例，不能当已知结论用。</p>" % (kv(R("V15")), kv(R("V16")), kv(R("V17"))))
blk("6.7 信号命中率 vs 可成交命中率")
add("<p>不做任何可成交过滤（信号一出就当成已买入）%s，与做了过滤的基准 %s 相比，胜率差 %.1f pp、样本差 %d 笔。也就是说涨/跌停与停牌这层现实约束只吃掉 %.1f%%~%.1f%% 的候选，<b>并没有把胜率抬上去也没把它拉下去</b>。结论：这套策略的瓶颈不在“买不进”，而在“买进了也不涨”。</p>" % (kv(R("V18")), kv(R("V01")), WR(R("V18"), "OOS") - WR(R("V01"), "OOS"), s(R("V18"), "OOS", "n", 0) - s(R("V01"), "OOS", "n", 0), (1 - s(R("V01"), "OOS", "fill_rate", 0)) * 100, (1 - s(R("V01"), "IS", "fill_rate", 0)) * 100))
open(os.path.join(EXP, "html_body.json"), "w", encoding="utf-8").write(json.dumps(H, ensure_ascii=False))
print("S4B ok sections=%d chars=%d isb=%s oosb=%s" % (len(H), sum(len(x) for x in H), isb.split("_")[0], oosb.split("_")[0]))
