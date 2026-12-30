/// <reference types="astro/client" />

import type { Session } from '@/lib/auth/session';
import type { Locale } from '@/lib/i18n';

declare global {
  namespace App {
    interface Locals {
      /** 当前请求的会话（按需懒加载，见 lib/auth/context.ts） */
      session?: Session;
      /** 当前语言 */
      locale: Locale;
      /** 去掉语言前缀的路径，如 /article/1 */
      pathname: string;
      trafficChecked?: boolean;
      visitTicket?: string; searchEmpty?: boolean;
    }
  }
}

export {};
