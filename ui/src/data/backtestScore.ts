// 由 scripts/backtest.mjs 生成，请勿手改。重新生成：node scripts/backtest.mjs
// 这是「技术面信号体系」的组合级历史回测成绩单，口径见文件内 rule/notes 字段。
export const BACKTEST_SCORE = {
  "generatedAt": "2026-10-01 16:58:11",
  "pool": {
    "sampled": 300,
    "withData": 299,
    "universe": 4482
  },
  "segment": {
    "from": "2025-06-01",
    "to": "2026-09-30",
    "fullSample": false
  },
  "rule": {
    "hold": 5,
    "cost": 0.202,
    "cooldown": 10,
    "entry": "信号次日开盘价买入",
    "exit": "持有满5个交易日收盘卖出"
  },
  "range": {
    "from": "2025-06-04",
    "to": "2026-09-30",
    "tradingDays": 326
  },
  "trades": 4491,
  "batches": 321,
  "avgPositions": 13.990654205607477,
  "batchAvg": -0.0045751988191166,
  "batchWinRate": 53.271028037383175,
  "denseAvg": 0.3145893934396955,
  "sparseAvg": -0.2708496586464683,
  "missed": 13,
  "win": 2196,
  "lose": 2295,
  "rate": 48.897795591182366,
  "avg": 0.2326611390599728,
  "median": -0.202,
  "p10": -8.009308970099669,
  "best": 67.10466666666667,
  "worst": -37.55051266984943,
  "idxRet": 13.802203660920576,
  "benchAvg": 0.3425942137533501,
  "benchN": 4491,
  "edge": -0.10993307469337729,
  "sweet": {
    "filter": "技术分 60 ~ 89",
    "maxTech": 90,
    "trades": 1926,
    "win": 1012,
    "rate": 52.54413291796469,
    "avg": 0.6690528045293462,
    "median": 0.2869975550122383,
    "benchAvg": 0.5696999801052107,
    "edge": 0.09935282442413551
  },
  "tagRows": [
    {
      "tag": "MACD金叉",
      "n": 3204,
      "win": 1608,
      "rate": 50.187265917603,
      "avg": 0.32024674837338163
    },
    {
      "tag": "趋势跟随",
      "n": 1287,
      "win": 588,
      "rate": 45.68764568764569,
      "avg": 0.014615845944072673
    }
  ]
};
