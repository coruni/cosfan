/**
 * 上传进度面板。
 *
 * 大图上传时前端要先在本地压缩、再把文件推给服务端、服务端还要转 AVIF，
 * 这三段加起来几十秒，期间原按钮只是变灰，很容易让人以为「点了没反应」。
 * 这里在页面底部居中显示一条进度条：文件名、当前阶段、百分比。
 *
 * 走 DOM 直出（与 interactions.ts 的 toast 同风格），不依赖任何框架；
 * 多个上传并发时面板会纵向堆叠，互不覆盖。
 *
 * 文案直接从 <html lang> 判断中英文，避免把整份 i18n 词表打进客户端包
 * （与 scripts/select.ts 的处理一致）。
 */

export type UploadStage = 'compress' | 'upload' | 'process';

export interface UploadProgressState {
  /** 当前第几个文件（1-based） */
  index: number;
  total: number;
  filename: string;
  stage: UploadStage;
  /** 0~100，仅 upload 阶段有意义；其余阶段传 undefined 走不定进度 */
  percent?: number;
  /** 附加信息，如「12.4MB → 840KB」 */
  detail?: string;
}

export interface UploadPanel {
  update(state: UploadProgressState): void;
  close(): void;
}

const HOST_ID = 'upload-progress-host';

const HOST_CLASS =
  'pointer-events-none fixed bottom-4 left-1/2 z-[1750] flex w-[min(92vw,24rem)] -translate-x-1/2 flex-col gap-2';

function texts() {
  const zh = (document.documentElement.lang || 'zh').toLowerCase().startsWith('zh');
  return zh
    ? {
        uploading: '上传中',
        compress: '本地压缩中…',
        process: '服务器处理中…',
        done: '上传完成',
      }
    : {
        uploading: 'Uploading',
        compress: 'Compressing locally…',
        process: 'Processing on server…',
        done: 'Upload complete',
      };
}

function ensureHost(): HTMLElement {
  let host = document.getElementById(HOST_ID);
  if (!host) {
    host = document.createElement('div');
    host.id = HOST_ID;
    host.className = HOST_CLASS;
    host.setAttribute('aria-live', 'polite');
    document.body.appendChild(host);
  }
  return host;
}

/** 创建一个进度面板；用完必须 close()，否则会一直挂在页面上 */
export function createUploadPanel(): UploadPanel {
  const label = texts();
  const host = ensureHost();

  const el = document.createElement('div');
  el.className =
    'pointer-events-auto rounded-xl border border-border bg-popover p-3 text-popover-foreground shadow-xl';
  el.setAttribute('role', 'status');
  el.innerHTML = `
    <div class="mb-1.5 flex items-baseline justify-between gap-2">
      <span class="text-xs font-medium" data-upload-title></span>
      <span class="text-muted-foreground text-xs tabular-nums" data-upload-status></span>
    </div>
    <p class="text-muted-foreground mb-2 truncate text-xs" data-upload-file></p>
    <div class="h-1.5 overflow-hidden rounded-full bg-muted">
      <div class="h-full rounded-full bg-primary transition-[width] duration-150 ease-out" data-upload-bar style="width:0%"></div>
    </div>
  `;

  const titleEl = el.querySelector<HTMLElement>('[data-upload-title]')!;
  const statusEl = el.querySelector<HTMLElement>('[data-upload-status]')!;
  const fileEl = el.querySelector<HTMLElement>('[data-upload-file]')!;
  const barEl = el.querySelector<HTMLElement>('[data-upload-bar]')!;

  host.appendChild(el);

  let closed = false;

  return {
    update(state) {
      if (closed) return;

      const suffix = state.total > 1 ? ` ${state.index}/${state.total}` : '';
      titleEl.textContent = `${label.uploading}${suffix}`;

      const name = state.filename || 'image';
      fileEl.textContent = state.detail ? `${name} · ${state.detail}` : name;
      fileEl.title = name;

      // 压缩与服务器处理都无法拿到真实百分比 —— 用「脉冲满条」表示还在动，
      // 千万不要停在 0% 或 99%，那正是让人误判卡死的元凶。
      const indeterminate = state.stage !== 'upload';
      barEl.classList.toggle('animate-pulse', indeterminate);

      if (state.stage === 'upload') {
        const pct = Math.max(0, Math.min(100, Math.round(state.percent ?? 0)));
        barEl.style.width = `${pct}%`;
        statusEl.textContent = `${pct}%`;
      } else {
        barEl.style.width = '100%';
        statusEl.textContent = state.stage === 'compress' ? label.compress : label.process;
      }
    },

    close() {
      if (closed) return;
      closed = true;

      el.style.transition = 'opacity 160ms ease, transform 160ms ease';
      el.style.opacity = '0';
      el.style.transform = 'translateY(6px)';
      window.setTimeout(() => {
        el.remove();
        if (host.children.length === 0) host.remove();
      }, 180);
    },
  };
}