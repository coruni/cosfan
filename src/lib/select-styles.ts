/**
 * 自定义下拉（Select / Combobox）的样式常量。
 *
 * 由 `components/ui/Select.astro`（服务端渲染）与 `scripts/select.ts`
 * （运行期动态创建）共用，避免两边 class 漂移。
 *
 * 固定选项使用只读触发器，开启检索时可输入关键词过滤选项。
 */

/** 触发器：只读选择或输入检索（无边框，靠底色区分） */
export const SELECT_TRIGGER_CLASS =
  'bg-muted focus-visible:ring-ring/50 h-9 w-full min-w-0 rounded-md px-3 pr-8 text-sm transition-[color,box-shadow] outline-none read-only:cursor-pointer read-only:select-none read-only:caret-transparent placeholder:text-muted-foreground focus-visible:ring-[3px] disabled:cursor-not-allowed disabled:opacity-50';

/**
 * 弹出面板。
 * 注意：面板是 position: fixed，百分比宽度以视口为基准，
 * 这里绝不能写 `w-full` / `min-w-full`（会变成 100vw 铺满屏幕）。
 * 面板最窄等于触发器宽度由 popover.ts 的 matchWidth 以内联 px 处理，
 * 宽度本身按内容收缩，并用 max-w 夹在视口内。
 */
export const SELECT_PANEL_CLASS =
  'bg-popover text-popover-foreground z-[1300] hidden w-max max-w-[calc(100vw_-_1rem)] max-h-60 overflow-y-auto rounded-md p-1 opacity-0 shadow-lg data-[open=true]:block data-[positioned=true]:opacity-100';

/** 单个选项（data-hidden=true 是检索时被过滤掉的行） */
export const SELECT_OPTION_CLASS =
  'relative flex cursor-pointer items-center gap-2 rounded-sm px-2 py-1.5 text-sm outline-none select-none data-[active=true]:bg-accent data-[active=true]:text-accent-foreground data-[disabled=true]:pointer-events-none data-[disabled=true]:opacity-50 data-[hidden=true]:hidden';

/** 「没有匹配项」提示 */
export const SELECT_EMPTY_CLASS = 'text-muted-foreground px-2 py-1.5 text-sm';

/** 触发器右侧尖角图标：绝对定位在文本框右内边距里，可点击开 / 关面板 */
export const SELECT_CARET_CLASS =
  'text-muted-foreground absolute top-1/2 right-3 size-4 -translate-y-1/2 cursor-pointer opacity-50 ' +
  'data-[loading=true]:rounded-full data-[loading=true]:border-2 data-[loading=true]:border-t-transparent ' +
  'data-[loading=true]:opacity-100 data-[loading=true]:[&>svg]:hidden motion-safe:data-[loading=true]:animate-spin';

/** 尖角图标（与 Icon 组件同一份路径，供 JS 动态创建复用） */
export const SELECT_CARET_HTML =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="size-4" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>';
