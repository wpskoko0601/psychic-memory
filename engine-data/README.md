# engine-data · 运行时真源（任务卡 110，2026-10-22）

**这里放的是「活着就要用的」外部真源，不是历史档案。** 归档 zip 留在 `_archive/`，
两份东西互不引用：运行时只认本目录，归档件只供人工取证。

## 一、为什么有这个目录

卡 104 把三仓合并成一本仓后，还有三处读取点仍指向已删除的旧仓：

| 旧读取点 | 旧路径 | 后果 |
|---|---|---|
| `canonical_backtest.tractor_root()` | `D:\QuantTrader` | canonical 回测 9 条判据全红 |
| `redline_gate.scanner_path()` | `D:\QuantTrader\scripts\scan_public_redline.py` | 一切出仓产物写不出来 |
| `verify_factor_catalog` V6 | `D:\QuantTrader`（import 因子本尊） | 9 因子比对降级成 SKIP |

卡 110 把这四处依赖**文件级迁入**本目录，读取点全部改指仓内路径。

## 二、目录内容

```
engine-data/
├─ py/
│  └─ quant_trader/                 ← 加进 sys.path 就能 `import quant_trader`
│     ├─ __init__.py                逐字节原样
│     ├─ backtest/{engine,costs,metrics}.py    逐字节原样（canonical 引擎本体）
│     ├─ strategy/base.py            逐字节原样（Strategy / Signal 抽象）
│     └─ factors/{base,builtin,builtin_ext}.py 逐字节原样（V6 的比对本尊）
├─ redline/
│  └─ scan_public_redline.py       逐字节原样（红线规则集 R01~R07/R09）
├─ MANIFEST.sha1                   逐文件 sha1（改了就对不上）
└─ README.md
```

## 三、迁入的边界（重要）

**迁的**：canonical 回测真正 import 到的闭包。`engine.py` 只依赖 `costs` / `metrics` /
`strategy.base`；V6 只依赖 `factors.base` / `builtin` / `builtin_ext`。

**不迁的（有据可查，不是漏了）**：

- `quant_trader/backtest/grid.py` — 本仓已有 `src/quant/backtest/grid.py`，不要第二份。
- `quant_trader/strategy/{registry,builtin}.py` — 引擎只认「外部传进来的 Strategy 子类」，
  canonical 自己造 `WeightStrategy`，用不到内置策略注册表。
- `quant_trader/factors/standardize.py` — 本仓 `factor_lib` 自带打分链。
- `quant_trader/{data,execution,paper,portfolio,risk,selection,interface}/**` — 本仓同职能模块
  早已自立（信号/组合/风控/审计各层），迁进来只会造成两套并存。
- 研究线的 `reports/*.csv`（净值/回测曲线）— 那是**停更的静态数据**，属死档案；迁进来
  会让 `xrecon.py` 拿冻结快照当活数据算差额，等于造假。故 `xrecon` 改读仓内
  `engine-data/xrecon/`（本仓自有位），没有文件就如实报「取不到」。

**三个 `__init__.py` 是唯一被改过的文件**：原包 `__init__` 会把 grid / registry / builtin
strategies / standardize 一起 import 进来，那些文件没迁，必须裁到只剩迁入的子集。
裁剪内容只是 `__all__` 与 import 列表，**不碰任何计算逻辑**。

## 四、不许做的事

1. **不许在运行时读 `_archive/*.zip`。** 归档件是取证用的死档案，不是依赖。
2. 不许把 `_archive` 解包到本目录「顺手补全」—— 要什么文件就单独迁哪一个，并在
   本 README 与 `MANIFEST.sha1` 里留痕。
3. 不许改这里的引擎/因子/规则文件。它们与上游同一份，改了 `engine_sha1()` 立刻变，
   canonical 的 C1 会红。要改引擎 = 另立卡，改完重新迁、重新钉指纹。

## 五、指纹

`canonical_backtest.engine_sha1()` = `engine.py + costs.py + metrics.py + strategy/base.py`
合并 sha1，当前 **`9521fe63e2b2`** —— 与归档前研究线仓的同一串完全一致（逐字节迁入，
不是重写）。这个指纹进 canonical 的审计 payload 与参数指纹，**升版本前先看它**。
