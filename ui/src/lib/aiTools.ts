// AI 助手的「手」—— 它能调用的工具清单
//
// 【这个文件只有声明，执行在 App.tsx】schema 是给大模型看的说明书，
//   必须写清楚"什么时候用"（用户口语怎么说），否则模型会漏调或乱调。
//
// 【边界（改这个文件前必读）】
//   ① 只允许**可逆的、针对单个对象**的动作。禁止出现：清空自选 / 批量删除 /
//      任何涉及资金的操作。理由：大模型一定会理解错指令，单个增删用户看一眼
//      就知道对不对、也能自己改回来；而"清空"是不可逆的，一次误解就是一次事故。
//   ② 名字一旦发布就是稳定接口 —— 改名的后果是模型把参数塞错工具，不自知。
//   ③ 描述用中文口语写。模型靠它判断"用户说这句话时该不该动手"。
export interface ToolDef {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

/** 转成云 SDK 需要的 { type, function } 形状。
 *  【为什么分两层】上面那种扁平写法是给人看/维护的（一眼能扫完十几个工具）；
 *   而协议要求外面包一层 type:'function'。转换只此一处，别在调用点各写一遍。 */
export function toSdkTools(tools: ToolDef[] = AI_TOOLS): {
  type: 'function';
  function: { name: string; description: string; parameters: Record<string, unknown> };
}[] {
  return tools.map((t) => ({
    type: 'function' as const,
    function: { name: t.name, description: t.description, parameters: t.parameters }
  }));
}

export const AI_TOOLS: ToolDef[] = [
  /* ---------------- 读：行情与数据 ---------------- */
  {
    name: 'get_stock_quote',
    description:
      '读取一只股票此刻的实时行情：价格、涨跌幅、成交额、换手率、量比、市值、60日涨跌幅、主力净流入、所属行业。' +
      '用户问某只票"现在怎么样/多少钱/涨了多少"时调用。',
    parameters: {
      type: 'object',
      properties: {
        code: { type: 'string', description: '6 位股票代码，如 600519、002594' }
      },
      required: ['code']
    }
  },
  {
    name: 'search_stock',
    description:
      '按名称或代码片段搜索股票，返回匹配的代码与名称。' +
      '当用户只说了一个名字（如"茅台"）而你手上没有它的代码时，先用这个工具找到代码。',
    parameters: {
      type: 'object',
      properties: {
        keyword: { type: 'string', description: '股票名称片段或代码片段，如 茅台、比亚迪、6005' }
      },
      required: ['keyword']
    }
  },
  {
    name: 'get_top_movers',
    description: '读取今日涨幅榜或跌幅榜前若干名。用户问"今天涨得最猛的/跌得最惨的是哪些"时调用。',
    parameters: {
      type: 'object',
      properties: {
        direction: { type: 'string', enum: ['up', 'down'], description: 'up=涨幅榜，down=跌幅榜' },
        limit: { type: 'number', description: '返回条数，默认 10，最大 30' }
      },
      required: ['direction']
    }
  },
  {
    name: 'get_industry_ranking',
    description: '读取今日行业板块的涨跌幅排行（哪个板块最强、哪个最弱）。',
    parameters: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: '每个方向返回几条，默认 8' }
      }
    }
  },
  {
    name: 'get_kline_summary',
    description:
      '读取一只股票最近 N 个交易日的日K线摘要：区间涨跌幅、最高最低、最新收盘、均线位置、量能变化。' +
      '用户问"最近走势如何 / 是不是在高位 / 有没有放量"时调用。',
    parameters: {
      type: 'object',
      properties: {
        code: { type: 'string', description: '6 位股票代码' },
        days: { type: 'number', description: '回溯交易日数，默认 60，最大 240' }
      },
      required: ['code']
    }
  },

  /* ---------------- 读：外部数据（问财，需用户在 AI 设置里填问财 Key） ----------------
   * 【为什么给 AI 接问财】应用内置行情只有价格/估值维度；问财官方 OpenAPI 补上
   *   财务/宏观/基金/期货、自然语言选股、新闻/公告/研报 —— AI 才能答"最近有什么新闻"
   *   "帮我筛出低估值大盘股"这类超出站内数据的问题。Key 没配时执行器会返回引导话术。 */
  {
    name: 'wencai_query',
    description:
      '查同花顺问财的结构化数据（需要用户已配问财Key）。kind 可选：market=行情、finance=财务、' +
      'index=指数、fund=基金、macro=宏观、futures=期货、astock=自然语言选股。' +
      'query 用自然语言，如"贵州茅台今日行情""市盈率低于20且ROE大于15%的股票"。' +
      '用户问财务、资金面、行业对比，或让你按条件筛选一批股票时调用。',
    parameters: {
      type: 'object',
      properties: {
        kind: {
          type: 'string',
          enum: ['market', 'finance', 'index', 'fund', 'macro', 'futures', 'astock'],
          description: '查询类别'
        },
        query: { type: 'string', description: '自然语言查询句' }
      },
      required: ['kind', 'query']
    }
  },
  {
    name: 'wencai_search',
    description:
      '搜同花顺问财的资讯（需要用户已配问财Key）。kind 可选：news=新闻、announcement=公告、report=研报。' +
      '用户问"最近有什么消息/新闻/公告/研报"、或你判断需要近期事件佐证时调用。',
    parameters: {
      type: 'object',
      properties: {
        kind: {
          type: 'string',
          enum: ['news', 'announcement', 'report'],
          description: '搜索类别'
        },
        query: { type: 'string', description: '搜索关键词，如"人工智能行业新闻""贵州茅台公告"' }
      },
      required: ['kind', 'query']
    }
  },

  /* ---------------- 写：替用户干活（都是可逆的单个动作） ---------------- */
  {
    name: 'add_to_watchlist',
    description: '把一只股票加入用户的自选股。用户说"加自选 / 关注一下 / 帮我盯着这只"时调用。',
    parameters: {
      type: 'object',
      properties: { code: { type: 'string', description: '6 位股票代码' } },
      required: ['code']
    }
  },
  {
    name: 'remove_from_watchlist',
    description: '把一只股票从自选股里移除。用户说"取消关注 / 从自选删掉这只"时调用。',
    parameters: {
      type: 'object',
      properties: { code: { type: 'string', description: '6 位股票代码' } },
      required: ['code']
    }
  },
  {
    name: 'add_to_risk_list',
    description: '把一只股票加进「风控」名单（用来算仓位的那份清单）。',
    parameters: {
      type: 'object',
      properties: { code: { type: 'string', description: '6 位股票代码' } },
      required: ['code']
    }
  },
  {
    name: 'remove_from_risk_list',
    description: '把一只股票从「风控」名单里移出。',
    parameters: {
      type: 'object',
      properties: { code: { type: 'string', description: '6 位股票代码' } },
      required: ['code']
    }
  },
  {
    name: 'open_stock',
    description: '替用户打开某只股票的详情页（K线、指标、操作结论都在这页）。用户说"打开看看 / 给我看看这只"时调用。',
    parameters: {
      type: 'object',
      properties: { code: { type: 'string', description: '6 位股票代码' } },
      required: ['code']
    }
  },
  {
    name: 'switch_tab',
    description:
      '切换到应用里的某个页面。可选的页面：行情总览、全市场、行业全景、自选股、AI 荐股、风控、持仓、条件选股、因子台账、预测。' +
      '用户说"带我去荐股页 / 打开风控"时调用。',
    parameters: {
      type: 'object',
      properties: {
        tab: {
          type: 'string',
          enum: ['overview', 'market', 'watch', 'recommend', 'risk', 'position', 'screener'],
          description: '目标页面标识'
        }
      },
      required: ['tab']
    }
  }
];
