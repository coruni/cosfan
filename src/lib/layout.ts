import { cn } from './utils';

/**
 * 全站页面宽度统一入口。
 * 各视图只引用这里的类名，不再各自写 max-w-[1500px] / max-w-6xl，
 * 保证所有页面左右边界对齐、切换页面时不出现横向位移。
 *
 * 关于留白：外层 <main> 已有 p-4 / md:p-8 内边距，这里只负责最大宽度。
 * 宽屏下过窄的 max-w 会让 main 两侧堆积大量空白，因此常规页放到 1728px、
 * 图文页放到 1840px，只有在超宽屏才真正收敛。
 */
export const PAGE_WIDTHS = {
  /** 常规内容页（列表、详情、个人中心） */
  default: 'max-w-[1728px]',
  /** 需要更多横向空间（图文详情、下载页） */
  wide: 'max-w-[1840px]',
  /** 表单 / 结果页：保持窄栏，避免输入行过长 */
  narrow: 'max-w-[880px]',
} as const;

export type PageWidth = keyof typeof PAGE_WIDTHS;

/** 生成容器类名：居中 + 统一最大宽度 + 可选附加类名 */
export function pageContainer(width: PageWidth = 'default', extra?: string): string {
  return cn('mx-auto w-full', PAGE_WIDTHS[width], extra);
}
