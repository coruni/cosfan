/**
 * 自定义下拉（Select）的样式常量。
 *
 * 由 `components/ui/Select.astro`（服务端渲染）与 `scripts/select.ts`
 * （运行期动态创建）共用，避免两边 class 漂移。
 */

/** 触发器按钮 */
export const SELECT_TRIGGER_CLASS =
  'border-input dark:bg-input/30 focus-visible:border-ring focus-visible:ring-ring/50 flex h-9 w-full items-center justify-between gap-2 rounded-md border bg-transparent px-3 text-sm whitespace-nowrap shadow-xs transition-[color,box-shadow] outline-none focus-visible:ring-[3px] disabled:cursor-not-allowed disabled:opacity-50';

/**
 * 弹出面板。
 * 注意：面板是 position: fixed，百分比宽度以视口为基准，
 * 这里绝不能写 `w-full` / `min-w-full`（会变成 100vw 铺满屏幕）。
 * 面板最窄等于触发器宽度由 popover.ts 的 matchWidth 以内联 px 处理，
 * 宽度本身按内容收缩，并用 max-w 夹在视口内。
 */
export const SELECT_PANEL_CLASS =
  'bg-popover text-popover-foreground z-[1300] hidden w-max max-w-[calc(100vw_-_1rem)] max-h-60 overflow-y-auto rounded-md border p-1 opacity-0 shadow-md data-[open=true]:block data-[positioned=true]:opacity-100';

/** 单个选项 */
export const SELECT_OPTION_CLASS =
  'relative flex cursor-pointer items-center gap-2 rounded-sm px-2 py-1.5 text-sm outline-none select-none data-[active=true]:bg-accent data-[active=true]:text-accent-foreground data-[disabled=true]:pointer-events-none data-[disabled=true]:opacity-50';

/** 触发器右侧的 chevron 图标（与 Icon 组件同一份路径，供 JS 动态创建复用） */
export const SELECT_CARET_HTML =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="shrink-0 text-muted-foreground size-4 opacity-50" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>';
