/* 自动生成，别手改 —— 由 ui/scripts/gen-param-baseline.mjs 从 DB param_baseline 导出。
 *
 * 生成时间：2026-11-03T14:28:40.248Z
 *
 * 【为什么前端要内联这份快照】
 *   参数锁（paramLock.ts）需要知道"后端认为的数是多少"才能点名告警，
 *   而页面是静态单文件、不可能在打开时读 DB。所以构建期把权威值烧进产物，
 *   audit E18 负责盯"这份快照有没有过期"—— 过期就红，不靠人记得重跑。
 *
 * 【口径差异必须写在这里，不许只在代码注释里】
 *   top_n：库 10 / 配置 10 / 前端 5（候选只数）
 *   hold_days：库 10 / 配置 10 / 前端 5（持有交易日）
 */
export const PARAM_BASELINE = {
  "generatedAt": "2026-11-03T14:28:40.248Z",
  "db": {
    "topN": 10,
    "holdDays": 10,
    "feeSingleSide": 0.0003,
    "error": null
  },
  "config": {
    "topN": 10,
    "holdDays": 10,
    "roundTripFee": 0.0016
  },
  "frontend": {
    "topN": 5,
    "holdDays": 5,
    "roundTripPct": null
  },
  "diffs": [
    {
      "key": "top_n",
      "db": 10,
      "config": 10,
      "frontend": 5,
      "note": "候选只数"
    },
    {
      "key": "hold_days",
      "db": 10,
      "config": 10,
      "frontend": 5,
      "note": "持有交易日"
    }
  ]
} as const;
