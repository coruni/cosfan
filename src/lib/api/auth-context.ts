/**
 * 认证上下文：调用数据层时携带的会话信息。
 * 原先定义在 api/http.ts（上游 HTTP 客户端），本地化后独立出来，
 * 确保没有任何模块还间接依赖上游地址。
 */
export interface AuthContext {
  /** 会话 id（sessions.id，同时作为 cookie 中的 access_token） */
  token?: string;
  deviceId?: string;
  deviceType?: 'web' | 'server';
}

/** 通用请求选项（后台/内部调用复用） */
export interface RequestOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  query?: Record<string, unknown>;
  body?: unknown;
  auth?: AuthContext;
  headers?: Record<string, string>;
  silent?: boolean;
}
