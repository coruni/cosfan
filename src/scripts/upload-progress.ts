/**
 * 上传进度的原位展示（不弹浮层）。
 *
 * 设计取舍：进度属于「这一张图」，所以要长在这张图的位置上，而不是飘在
 * 屏幕角落。两种形态：
 *   - 图集批量上传 → 每个文件在图片网格里先占一张同尺寸占位卡，卡内进度条
 *   - 单图字段（封面 / 头像）→ 直接把按钮文字换成「压缩中… / 上传中 45%」
 *
 * 模态弹窗在 top layer，浮层还容易被挡住/串位置，原位展示没有这个问题。
 */

export type UploadStage = 'compress' | 'upload' | 'process';

export interface UploadState {
  stage: UploadStage;
  /** 0~100，仅 upload 阶段有真实值 */
  percent?: number;
  /** 附加信息，如「12.4MB → 840KB」 */
  detail?: string;
}

/** 按 <html lang> 判断中英文，避免把整份 i18n 词表打进客户端包 */
export function isZh(): boolean {
  return (document.documentElement.lang || 'zh').toLowerCase().startsWith('zh');
}

function stageText(state: UploadState, zh: boolean): string {
  if (state.stage === 'compress') return zh ? '压缩中…' : 'Compressing…';
  if (state.stage === 'process') return zh ? '处理中…' : 'Processing…';
  return zh ? '上传中' : 'Uploading';
}

/** 按钮文案：`压缩中…` / `上传中 45%` / `处理中…` */
export function progressLabel(state: UploadState, zh = isZh()): string {
  const base = stageText(state, zh);
  return state.stage === 'upload' && typeof state.percent === 'number'
    ? `${base} ${state.percent}%`
    : base;
}

export interface CardPlaceholder {
  el: HTMLElement;
  update(state: UploadState): void;
}

/**
 * 图片网格里的上传占位卡：与真实图卡同尺寸（aspect-3/4），
 * 传完由调用方移除并换成真实卡片，网格不会跳动。
 */
export function createCardPlaceholder(filename: string, zh = isZh()): CardPlaceholder {
  const el = document.createElement('div');
  el.className = 'relative overflow-hidden rounded-lg border bg-muted';
  el.innerHTML = `
    <div class="flex aspect-3/4 flex-col items-center justify-center gap-2 p-2">
      <span class="text-muted-foreground w-full truncate text-center text-[10px] tabular-nums" data-ph-status>0%</span>
      <div class="bg-background h-1 w-full overflow-hidden rounded-full">
        <div class="bg-primary h-full rounded-full transition-[width] duration-150 ease-out" data-ph-bar style="width:0%"></div>
      </div>
      <span class="text-muted-foreground w-full truncate text-center text-[10px]" data-ph-name></span>
    </div>
  `;

  const statusEl = el.querySelector<HTMLElement>('[data-ph-status]')!;
  const barEl = el.querySelector<HTMLElement>('[data-ph-bar]')!;
  const nameEl = el.querySelector<HTMLElement>('[data-ph-name]')!;

  nameEl.textContent = filename;
  nameEl.title = filename;

  return {
    el,
    update(state) {
      if (state.stage === 'upload') {
        const pct = Math.max(0, Math.min(100, Math.round(state.percent ?? 0)));
        barEl.classList.remove('animate-pulse');
        barEl.style.width = `${pct}%`;
        statusEl.textContent = `${pct}%`;
        statusEl.title = state.detail ?? '';
      } else {
        // 压缩与服务器处理拿不到真实百分比：整条脉动表示「还在动」，
        // 停在 0% / 99% 才是让人以为卡死的元凶。
        barEl.classList.add('animate-pulse');
        barEl.style.width = '100%';
        statusEl.textContent = stageText(state, zh);
        statusEl.title = state.detail ?? '';
      }
    },
  };
}