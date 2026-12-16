---
title: 量化系统 · 接手说明（数据层归位与下一步）
summary: "说明已交付的数据层两个模块从哪来、该放进 D:\\量化系统 的哪个目录、怎么归位、归位后用什么验证，以及本阶段的下一步。文内附上我在自己工作区真实运行 check_layout.py 的完整输出（含 5 条失败项，原因是数据层尚未归位，属预期），并说明本阶段范围为研究系统加纸上前向模拟、不接入券商。"
---

# 接手说明

这份说明只解决一件事：**把已经交付的数据层两个模块，正确地放进新骨架里，并验证它确实到位了。**

---

## 一、现在是什么状态（一句话）

项目骨架已经搭好，可以正常跑；但**数据层还没接进来**——`trade_calendar.py` 与 `daily_snapshot.py`
目前还在你的手上，没有放进骨架。所以现在这套骨架里**跑不起数据层**，这是实话，不是「大概能跑」。

本阶段的系统边界：**目标是研究系统 + 纸上前向模拟；已决定现阶段不接入券商。**
因此执行层只留空位与接口位置说明（`src\quant\execution\接口位置说明.md`），不做实现，也没有任何待办的下单动作。

---

## 二、已交付的数据层模块，从哪来

这些是之前那一版就交付给你的文件（**不需要重写，也不需要改动内容**）：

| 文件 | 它是什么 | 归位到哪 |
| --- | --- | --- |
| `trade_calendar.py` | 交易日历表维护（方案 3.1 步骤 1） | `D:\量化系统\src\quant\data\` |
| `daily_snapshot.py` | 每日数据快照（方案 3.1 步骤 6） | `D:\量化系统\src\quant\data\` |
| `data_layer_schema.sql` | 建表语句 | `D:\量化系统\src\quant\data\` |
| `verify_data_layer.py` | 数据层自检脚本（17 条判据） | `D:\量化系统\src\quant\data\` |
| `接入说明.md` | 数据层自己的接入说明 | `D:\量化系统\src\quant\data\` |
| `trade_calendar_holidays.csv` | 断网时的离线兜底节假日表 | `D:\量化系统\src\quant\data\`（若 `接入说明.md` 指定了别处，以那份为准） |
| `run_daily_data_layer.bat` | 双击就能跑当天数据 | `D:\量化系统\src\quant\data\` |
| `verify_report.txt` | 上一次自检的输出记录（历史存档） | 放 `D:\量化系统\data\` 或 `src\quant\data\` 都行 |

> **硬性约定：`trade_calendar.py` 与 `daily_snapshot.py` 必须放在同一个目录里。**
> 这两个文件不能分开，分开放会直接出问题。这也是下面验收脚本会单独检查的一项。

---

## 三、怎么归位（照着做）

1. 打开 `D:\量化系统`，确认里面已经能看到 `qs.py`、`check_layout.py`、`src`、`data`、`logs`、`docs` 这几个东西。
2. 进入 `src\quant\data\`。现在这个目录里只有一个 `__init__.py`（占位说明），这是正常的。
3. 把上面表格里的文件（`trade_calendar.py`、`daily_snapshot.py`、`data_layer_schema.sql`、`verify_data_layer.py`、`接入说明.md`、`trade_calendar_holidays.csv`、`run_daily_data_layer.bat`）**复制**进这个目录。
4. 复制完，这个目录里应当同时有 `trade_calendar.py` 和 `daily_snapshot.py` —— 数一眼就行。
5. 不需要改任何代码，也不需要改文件名。

---

## 四、归位后怎么验证（两步，别混着看）

### 第 1 步：骨架验收（这个脚本只管「东西齐不齐」）

在项目根目录双击 `run_skeleton_check.bat`，或运行：

```bat
"C:\Program Files\Python314\python.exe" qs.py verify
```

看的结果：执行层那几条和文档几条都是 `[PASS]`；**数据层那 5 条 `[FAIL]` 全部变成 `[PASS]`**，退出码从 1 变成 0。
归位成功就是这一条，很直接。

### 第 2 步：数据层自检（这个脚本才管「数据对不对」）

```bat
"C:\Program Files\Python314\python.exe" src\quant\data\verify_data_layer.py
```

预期：17 条判据全部 PASS，退出码 0。里面应当能看到这两条实测结论——
**2026-10-01 为休市（国庆），其后第 3 个交易日是 2026-10-12**；**2024 / 2025 / 2026 年开市天数为 242 / 243 / 242**。

> 两个脚本的分工要说清楚：`check_layout.py` 只看**骨架齐不齐**，它**不**检查数据层跑得对不对；
> 数据层的正确性一律以 `verify_data_layer.py` 的 17 条判据为准。别把「骨架全 PASS」当成「数据层没问题」。

---

## 五、我这边真实跑的那一遍（含失败项，如实贴出）

下面这段是**我在自己的工作区真实运行 `check_layout.py` 得到的完整输出**，不是我推测的「应该能过」。
跑的时候数据层还没归位，所以能看到 5 条 `[FAIL]` —— 这是**预期内的正常现象**，也正是你要解决的那 5 条。

两点说明，避免误会：

- 我把输出里的**工作区路径统一显示成了你的项目根目录** `D:\量化系统`，方便你对照（我这边的工作环境和你的 Windows 机器路径不同）。
- 「运行环境」那一行显示的是**我这边的环境**（Python 3.11.2 / Linux）。在**你的机器上**会显示 Python 3.14 和 Windows，
  这一行不影响任何判断，你只要看每项的 `[PASS]` / `[FAIL]` 即可。

```text
==============================================================
 量化系统 · 骨架验收（check_layout.py）
 检查根目录：D:\量化系统
==============================================================

[运行环境]
  [PASS] Python 版本（需要 3.10 以上）
         详情：当前 3.11.2
  [PASS] sqlite3 模块可用（数据库靠它）
         详情：已加载
  [PASS] 项目根目录可写
         详情：根目录可写
  [提示] 命令行输出编码
         详情：当前 utf-8（中文显示不正常时请看下面的修复）

[根目录关键文件]
  [PASS] README.md
         详情：已找到（9898 字节）
  [PASS] requirements.txt
         详情：已找到（1564 字节）
  [PASS] config.example.yaml
         详情：已找到（6265 字节）
  [PASS] qs.py
         详情：已找到（6611 字节）
  [PASS] check_layout.py
         详情：已找到（24220 字节）
  [PASS] .gitignore
         详情：已找到（845 字节）

[目录结构]
  [PASS] src/quant（主包）
         详情：目录已就位
  [PASS] src/quant 的包标记 __init__.py
         详情：已找到
  [PASS] src/quant/core（核心公共能力（配置、日志））
         详情：目录已就位
  [PASS] src/quant/core 的包标记 __init__.py
         详情：已找到
  [PASS] src/quant/cli（命令行（入口、子命令登记表））
         详情：目录已就位
  [PASS] src/quant/cli 的包标记 __init__.py
         详情：已找到
  [PASS] src/quant/data（数据层）
         详情：目录已就位
  [PASS] src/quant/data 的包标记 __init__.py
         详情：已找到
  [PASS] src/quant/signals（信号层）
         详情：目录已就位
  [PASS] src/quant/signals 的包标记 __init__.py
         详情：已找到
  [PASS] src/quant/portfolio（组合与风控层）
         详情：目录已就位
  [PASS] src/quant/portfolio 的包标记 __init__.py
         详情：已找到
  [PASS] src/quant/execution（执行层）
         详情：目录已就位
  [PASS] src/quant/execution 的包标记 __init__.py
         详情：已找到
  [PASS] src/quant/monitor（监控与对账层）
         详情：目录已就位
  [PASS] src/quant/monitor 的包标记 __init__.py
         详情：已找到

[骨架核心模块]
  [PASS] src/quant/core/config.py（配置读取）
         详情：已找到
  [PASS] src/quant/core/logging_setup.py（日志初始化）
         详情：已找到
  [PASS] src/quant/cli/registry.py（子命令集中登记处）
         详情：已找到
  [PASS] src/quant/cli/commands.py（子命令实现（status/verify/help））
         详情：已找到
  [PASS] data\ 目录
         详情：目录已就位
  [PASS] logs\ 目录
         详情：目录已就位
  [PASS] docs\ 目录
         详情：目录已就位

[代码可加载性]
  [PASS] 导入 quant.core.config
         详情：导入成功
  [PASS] 导入 quant.cli.registry（子命令登记表）
         详情：导入成功
  [PASS] 登记表无重名子命令
         详情：共登记 8 条：status、verify、help、data、signal、portfolio、execution、monitor
  [PASS] 承诺可用的 status / verify / help 都已登记
         详情：三个都在
  [PASS] 登记表中「已实现」的子命令都能找到对应函数
         详情：全部对应得上
  [PASS] 后续各层的子命令已预留登记位
         详情：已预留 5 条：data、signal、portfolio、execution、monitor

[配置文件]
  [PASS] 读取 config.example.yaml（能解析出关键项）
         详情：关键项齐全：项目.根目录、数据库.路径、数据源.优先级.1、日志.级别
  [提示] 你自己的 config.yaml（还没建也不算错）
         详情：尚未创建。系统当前会用 config.example.yaml 的默认值，可以先用着。
         说明：想改设置时：把 config.example.yaml 复制一份、改名成 config.yaml，按注释填。注意 config.yaml 不会被提交到 git。

[数据层归位]
  [FAIL] trade_calendar.py
         详情：未找到：D:\量化系统/src/quant/data/trade_calendar.py
         修复：把数据层交付包里的 trade_calendar.py 复制到 D:\量化系统/src/quant/data 下。
  [FAIL] daily_snapshot.py
         详情：未找到：D:\量化系统/src/quant/data/daily_snapshot.py
         修复：把数据层交付包里的 daily_snapshot.py 复制到 D:\量化系统/src/quant/data 下。
  [FAIL] data_layer_schema.sql
         详情：未找到：D:\量化系统/src/quant/data/data_layer_schema.sql
         修复：把数据层交付包里的 data_layer_schema.sql 复制到 D:\量化系统/src/quant/data 下。
  [FAIL] verify_data_layer.py
         详情：未找到：D:\量化系统/src/quant/data/verify_data_layer.py
         修复：把数据层交付包里的 verify_data_layer.py 复制到 D:\量化系统/src/quant/data 下（它负责数据层的 17 条自检）。
  [提示] 接入说明.md
         详情：未找到（不影响骨架验收）：D:\量化系统/src/quant/data/接入说明.md
         说明：建议把数据层交付包里的《接入说明.md》一起放到 D:\量化系统/src/quant/data 下，方便以后查。
  [提示] trade_calendar_holidays.csv
         详情：未找到（不影响骨架验收）：D:\量化系统/src/quant/data/trade_calendar_holidays.csv
         说明：建议把 trade_calendar_holidays.csv 放到 D:\量化系统/src/quant/data 下（这是断网时的兜底数据；若数据层的《接入说明.md》指定了别处，以那份说明为准）。
  [提示] run_daily_data_layer.bat
         详情：未找到（不影响骨架验收）：D:\量化系统/src/quant/data/run_daily_data_layer.bat
         说明：建议把 run_daily_data_layer.bat 放到 D:\量化系统/src/quant/data 下，双击就能跑当天数据。
  [FAIL] trade_calendar.py 与 daily_snapshot.py 同目录
         详情：缺少：trade_calendar.py、daily_snapshot.py
         修复：把两个文件都放进 D:\量化系统/src/quant/data，不要分开放到别处——它们必须待在一起。详见 docs/接手说明.md。
  [提示] 数据库文件 data\quant_data.db
         详情：尚未生成（数据层归位后第一次运行会创建）
         说明：数据层模块归位后，运行： "C:\Program Files\Python314\python.exe" src\quant\data\daily_snapshot.py

[执行层空位（本阶段不做实现）]
  [PASS] 接口位置说明.md
         详情：已找到
  [PASS] 执行层没有实现文件（只有 __init__.py）
         详情：确认没有实现文件
  [PASS] 执行层子命令登记位（标为「预留」）
         详情：已登记，且标为「预留」

[文档]
  [PASS] 系统蓝图.html
         详情：已找到
  [PASS] 接手说明.md
         详情：已找到

--------------------------------------------------------------
 小计：PASS 44 项 ｜ FAIL 5 项 ｜ 提示 6 项
 结论：骨架尚未完整就位（有 5 项没通过）。
       请按上面每条 [FAIL] 下方的「修复」逐项处理，然后重新运行本脚本。
       提示：数据层几个模块现在没归位是正常的，见 docs/接手说明.md。
--------------------------------------------------------------
```

**怎么读这段输出**：

- `[PASS]` 就是这一项没问题；`[FAIL]` 是必须处理的；`[提示]` 不扣分（比如「你的 config.yaml 还没建」）。
- 每条 `[FAIL]` 下面都有一行「修复」，写着具体该做什么，不用自己猜。
- 那 5 条 `[FAIL]` 全部集中在「数据层归位」一组：4 个文件没找到 + 1 条「两个模块必须同目录」。
  按第三节把文件复制进去，这 5 条就会一起消失。
- 结论行的小计写的是 **PASS 44 项 ｜ FAIL 5 项 ｜ 提示 6 项**，退出码 **1**。

---

## 六、顺手把配置也弄一下（可选，但推荐）

现在系统会用 `config.example.yaml` 模板里的默认值跑，不建 `config.yaml` 也能用。
想改设置时：把 `config.example.yaml` 复制一份、改名成 `config.yaml`，按里面的中文注释填。

- 缩进必须用**两个空格**，别用 Tab。
- `运行.模式` 本阶段固定填 `paper`（纸上模拟），不要改。
- `config.yaml` 是你的私人配置，不会被提交、也不用给别人。

---

## 七、下一步做什么

**归位完成之后，研究线的下一件事是：把信号层的规则写下来。**

顺序和理由（本阶段一律从研究线走，不涉及券商）：

1. ✅ 数据层归位（就是这份说明的第三节，半小时左右）
2. ⬜ 数据层补齐方案 3.1 里剩下的步骤
3. ⬜ 信号层：把你的选股规则写成固定规则，产出可重复、可追溯的名单
4. ⬜ 组合与风控：清单与各项上限
5. ⬜ 监控与对账：核对模拟成交 / 信号 / 数据快照三者是否一致
6. ⬜ 纸上前向模拟：每天出清单、只记录结果、不动钱（本阶段的目标终点）

其中第 3 步是**最需要你本人参与**的一步：规则是你定的，代理只负责把它落成能跑的代码。

---

## 八、几个容易混的地方

| 你可能想问 | 答案 |
| --- | --- |
| 骨架通过了，是不是数据层就能跑了？ | 不是。骨架验收只管「东西齐不齐」。数据层能不能跑、算得对不对，看 `verify_data_layer.py`。 |
| 那 5 条 `[FAIL]` 是我弄坏了吗？ | 不是。跑的时候数据层本来就没归位，这 5 条正是要你去处理的事项。 |
| 执行层为什么什么都没有？ | 本阶段已决定不接入券商，执行层只留空位与接口位置说明，不做实现，也没有任何待办的下单动作。 |
| 需要打电话给客户经理、开户、报备之类吗？ | 本阶段都不需要。那些事属于以后另起阶段的讨论，不在现在的范围里。 |
| 我要装 akshare / PyYAML 吗？ | 不装也能跑。装了数据层更好拿数据；配置读取有两个解析器兜底。 |
| 我该改哪个文件？ | 现阶段你只需要做「复制文件」这一件事。代码不要手改。 |
