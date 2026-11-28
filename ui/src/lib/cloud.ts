// 云服务客户端（唯一初始化点）——终端 后端接入
//
// 【它是什么】WorkBuddy 云服务的客户端封装：数据库 + 登录。给这个纯前端应用补上
//   "数据不跟浏览器走"的能力（自选股/荐股记录存云上，换设备登录即可取回）。
//
// 【唯一初始化点】全项目只在这里 createWorkBuddyCloud 一次，其它模块从这里 import。
//   endpoint / publishableKey 只来自 publicConfig（开通云服务时下发），绝不硬编码、绝不从
//   location/env 猜。publishableKey 只标识"哪个应用"、本身不带权限，服务端按 Origin 精确校验。
//
// 【离线/未登录怎么办】初始化是惰性的：只有真正调用云能力时才建客户端。
//   本地纯前端功能（行情、选股）在云不可用时必须照常工作 —— 云是"加分项"不是"前提"。
import { createWorkBuddyCloud } from '@tencent-ai/workbuddy-cloud-sdk';

/** 可选云服务公开配置：仅在显式配置 VITE_CLOUD_ENDPOINT 与 VITE_CLOUD_PUBLISHABLE_KEY 时启用。 */
const env = (import.meta as unknown as { env?: Record<string, string | undefined> }).env ?? {};
export const CLOUD_PUBLIC_CONFIG = {
  endpoint: String(env.VITE_CLOUD_ENDPOINT || '').trim(),
  oauthRelayBaseUrl: String(env.VITE_CLOUD_OAUTH_RELAY_URL || '').trim(),
  publishableKey: String(env.VITE_CLOUD_PUBLISHABLE_KEY || '').trim()
} as const;

/** 云数据库里的两行数据结构（与建表语句一一对应，只列前端真正读写的列）。 */
export interface WatchlistRow {
  id: string;
  owner_id: string;
  code: string;
  name: string | null;
  sort_order: number;
  joined_at: string | null;
  entry_price: number | null;
  target_gain: number | null;
  created_at: string;
  updated_at: string;
}

export interface RecommendLogRow {
  id: string;
  owner_id: string;
  log_date: string;
  code: string;
  name: string | null;
  payload: unknown;
  created_at: string;
}

/**
 * 传给 SDK 的 Database schema 类型（对齐 supabase 的 `createClient<Database>()`）。
 * Insert 里 owner_id 可选 —— 由建表 DEFAULT auth.uid() 填，前端不传。
 */
export interface Database {
  public: {
    Tables: {
      ss_watchlist: {
        Row: WatchlistRow;
        Insert: Partial<WatchlistRow> & { code: string };
        Update: Partial<WatchlistRow>;
        Relationships: [];
      };
      ss_recommend_logs: {
        Row: RecommendLogRow;
        Insert: Partial<RecommendLogRow> & { log_date: string; code: string };
        Update: Partial<RecommendLogRow>;
        Relationships: [];
      };
    };
    Views: Record<string, never>;
    Functions: Record<string, never>;
  };
}

type CloudClient = ReturnType<typeof createWorkBuddyCloud<Database>>;

let _client: CloudClient | null = null;

/** 取（或懒建）云客户端。所有云调用都从这里拿实例。 */
export function cloud(): CloudClient {
  if (!_client) {
    _client = createWorkBuddyCloud<Database>({
      endpoint: CLOUD_PUBLIC_CONFIG.endpoint,
      oauthRelayBaseUrl: CLOUD_PUBLIC_CONFIG.oauthRelayBaseUrl,
      publishableKey: CLOUD_PUBLIC_CONFIG.publishableKey
    });
  }
  return _client;
}

/** 云功能是否可用（本地"没网/没开云"时优雅降级到 localStorage，不炸页面）。 */
export function cloudAvailable(): boolean {
  return typeof window !== 'undefined' && !!CLOUD_PUBLIC_CONFIG.endpoint && !!CLOUD_PUBLIC_CONFIG.publishableKey;
}
