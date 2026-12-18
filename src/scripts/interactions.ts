/**
 * 全局原生交互：对话框 / 抽屉 / 下拉菜单 / 主题 / 开关 / Toast / 表单异步提交 / 顶部进度条。
 * 全部基于 data-* 属性与事件委托，页面无需额外 JS。
 */

type ToastKind = 'success' | 'error' | 'info';

interface ToastOptions {
  kind?: ToastKind;
  duration?: number;
}

const THEME_KEY = 'theme';

function qs<T extends Element>(sel: string, root: ParentNode = document): T | null {
  return root.querySelector<T>(sel);
}

function qsa<T extends Element>(sel: string, root: ParentNode = document): T[] {
  return Array.from(root.querySelectorAll<T>(sel));
}

/**
 * 同步页面滚动锁。
 * 走 html[data-scroll-locked]（globals.css 里同时把 scrollbar-gutter 改回 auto），
 * 按「当前还有没有浮层开着」重新计算，多个浮层叠加时不会互相覆盖。
 */
function syncScrollLock(): void {
  const anyOpen =
    document.querySelector('[data-sheet][data-open="true"]') !== null ||
    document.querySelector('dialog[data-dialog][open]') !== null;

  if (anyOpen) document.documentElement.dataset.scrollLocked = 'true';
  else delete document.documentElement.dataset.scrollLocked;
}

// ------------------------------------------------------------------ Toast

/** 服务端已在 BaseLayout 渲染 #toaster，这里兜底补上定位样式 */
const TOASTER_CLASS =
  'fixed bottom-4 right-4 z-[1700] flex max-w-[calc(100vw-2rem)] flex-col items-end gap-2 pointer-events-none';

function ensureToaster(): HTMLElement {
  let host = document.getElementById('toaster');
  if (!host) {
    host = document.createElement('div');
    host.id = 'toaster';
    host.setAttribute('aria-live', 'polite');
    document.body.appendChild(host);
  }
  if (!host.className.includes('z-[1700]')) {
    host.className = [host.className, TOASTER_CLASS].filter(Boolean).join(' ').trim();
  }
  return host;
}

let lastToast = { message: '', at: 0 };

export function toast(message: string, options: ToastOptions | ToastKind = {}): void {
  const opts: ToastOptions = typeof options === 'string' ? { kind: options } : options;
  const kind = opts.kind ?? 'info';
  if (!message) return;

  // 相同内容 1.2s 内只弹一次，避免重复提交/多次校验堆叠
  const now = Date.now();
  if (message === lastToast.message && now - lastToast.at < 1200) return;
  lastToast = { message, at: now };

  const host = ensureToaster();

  // 最多同时 3 条，超出移除最旧的
  while (host.children.length >= 3) host.firstElementChild?.remove();

  const el = document.createElement('div');
  const tone =
    kind === 'success'
      ? 'border-emerald-500/30 bg-emerald-50 text-emerald-900 dark:bg-emerald-950 dark:text-emerald-100'
      : kind === 'error'
        ? 'border-destructive/30 bg-destructive/10 text-destructive'
        : 'border-border bg-popover text-popover-foreground';

  el.className = `pointer-events-auto flex items-center gap-2 rounded-lg border px-4 py-3 text-sm shadow-lg ${tone}`;
  el.setAttribute('role', kind === 'error' ? 'alert' : 'status');
  el.textContent = message;
  host.appendChild(el);

  window.setTimeout(() => {
    el.style.transition = 'opacity 200ms ease, transform 200ms ease';
    el.style.opacity = '0';
    el.style.transform = 'translateY(6px)';
    window.setTimeout(() => el.remove(), 220);
  }, opts.duration ?? 3200);
}

declare global {
  interface Window {
    toast?: typeof toast;
  }
}
window.toast = toast;

// ------------------------------------------------------------------ 主题

export type ThemeMode = 'light' | 'dark' | 'system';

function systemPrefersDark(): boolean {
  return window.matchMedia('(prefers-color-scheme: dark)').matches;
}

export function applyTheme(mode: ThemeMode): void {
  const root = document.documentElement;
  const dark = mode === 'dark' || (mode === 'system' && systemPrefersDark());
  root.classList.toggle('dark', dark);
  root.dataset.themeMode = mode;
  try {
    localStorage.setItem(THEME_KEY, mode);
  } catch {
    /* 隐私模式忽略 */
  }
  document.dispatchEvent(new CustomEvent('theme:change', { detail: { mode, dark } }));
}

export function currentTheme(): ThemeMode {
  try {
    const saved = localStorage.getItem(THEME_KEY) as ThemeMode | null;
    if (saved === 'light' || saved === 'dark' || saved === 'system') return saved;
  } catch {
    /* ignore */
  }
  return 'system';
}

function nextTheme(mode: ThemeMode): ThemeMode {
  return mode === 'light' ? 'dark' : mode === 'dark' ? 'system' : 'light';
}

// ------------------------------------------------------------------ 进度条

let progressTimer: number | undefined;

function startProgress(): void {
  const bar = document.getElementById('top-progress');
  if (!bar) return;
  bar.style.transition = 'transform 200ms ease, opacity 200ms ease';
  bar.style.opacity = '1';
  bar.style.transform = 'scaleX(0.08)';
  window.clearInterval(progressTimer);
  progressTimer = window.setInterval(() => {
    const match = bar.style.transform.match(/scaleX\(([\d.]+)\)/);
    const value = match ? Number(match[1]) : 0.08;
    bar.style.transform = `scaleX(${Math.min(value + (1 - value) * 0.12, 0.92)})`;
  }, 240);
}

function finishProgress(): void {
  const bar = document.getElementById('top-progress');
  if (!bar) return;
  window.clearInterval(progressTimer);
  bar.style.transform = 'scaleX(1)';
  window.setTimeout(() => {
    bar.style.opacity = '0';
    window.setTimeout(() => {
      bar.style.transition = 'none';
      bar.style.transform = 'scaleX(0)';
    }, 260);
  }, 180);
}

// ------------------------------------------------------------------ 初始化

function init(): void {
  // 主题：同步一次（内联脚本已设置 class，这里补 dataset）
  applyTheme(currentTheme());

  window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
    if (currentTheme() === 'system') applyTheme('system');
  });

  // 顶部进度条
  window.addEventListener('beforeunload', startProgress);
  window.addEventListener('pageshow', finishProgress);
  finishProgress();

  document.addEventListener('click', (event) => {
    const target = event.target as HTMLElement | null;
    if (!target) return;

    // ---- Dialog 打开
    const dialogOpener = target.closest<HTMLElement>('[data-dialog-open]');
    if (dialogOpener) {
      const id = dialogOpener.getAttribute('data-dialog-open');
      const dialog = id ? (document.getElementById(id) as HTMLDialogElement | null) : null;
      if (dialog && !dialog.open) {
        event.preventDefault();
        dialog.showModal();
        syncScrollLock();
      }
      return;
    }

    // ---- Dialog 关闭
    const dialogCloser = target.closest<HTMLElement>('[data-dialog-close]');
    if (dialogCloser) {
      event.preventDefault();
      dialogCloser.closest('dialog')?.close();
      return;
    }

    // ---- Sheet 打开 / 关闭
    const sheetOpener = target.closest<HTMLElement>('[data-sheet-open]');
    if (sheetOpener) {
      const id = sheetOpener.getAttribute('data-sheet-open');
      const panel = id ? document.getElementById(id) : null;
      panel?.setAttribute('data-open', 'true');
      syncScrollLock();
      event.preventDefault();
      return;
    }
    const sheetCloser = target.closest<HTMLElement>('[data-sheet-close]');
    if (sheetCloser || target.closest('[data-sheet-overlay]')) {
      const panel =
        target.closest<HTMLElement>('[data-sheet]') ?? qs('[data-sheet][data-open="true"]');
      panel?.removeAttribute('data-open');
      syncScrollLock();
      // 抽屉里的导航是 <a href> 链接：只关抽屉，不能阻止跳转；
      // 关闭按钮 / 遮罩不是链接，才阻止默认行为。
      const isLink =
        sheetCloser instanceof HTMLAnchorElement && sheetCloser.hasAttribute('href');
      if (!isLink) event.preventDefault();
      return;
    }

    // ---- 下拉菜单
    const trigger = target.closest<HTMLElement>('[data-dropdown-trigger]');
    const menu = trigger?.closest<HTMLElement>('[data-dropdown]');
    if (trigger && menu) {
      const isOpen = menu.getAttribute('data-open') === 'true';
      qsa('[data-dropdown][data-open="true"]').forEach((el) => el.setAttribute('data-open', 'false'));
      menu.setAttribute('data-open', isOpen ? 'false' : 'true');
      event.preventDefault();
      return;
    }
    if (!target.closest('[data-dropdown-content]')) {
      qsa('[data-dropdown][data-open="true"]').forEach((el) => el.setAttribute('data-open', 'false'));
    }

    // ---- 主题切换
    const themeToggle = target.closest<HTMLElement>('[data-theme-toggle]');
    if (themeToggle) {
      applyTheme(nextTheme(currentTheme()));
      event.preventDefault();
      return;
    }

    // ---- 内部链接：进度条
    const link = target.closest<HTMLAnchorElement>('a[href]');
    if (link && link.origin === location.origin && !link.target && !link.hasAttribute('download')) {
      const url = new URL(link.href);
      if (url.pathname !== location.pathname || url.search !== location.search) startProgress();
    }
  });

  // 点击 dialog 背景关闭
  qsa<HTMLDialogElement>('dialog[data-dialog]').forEach((dialog) => {
    dialog.addEventListener('click', (event) => {
      if (event.target === dialog) dialog.close();
    });
    // 原生 close（含 Esc、表单 method=dialog）也要解锁滚动
    dialog.addEventListener('close', () => syncScrollLock());
  });

  // Esc 关闭下拉 / 抽屉
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    qsa('[data-dropdown][data-open="true"]').forEach((el) => el.setAttribute('data-open', 'false'));

    const openSheet = qs<HTMLElement>('[data-sheet][data-open="true"]');
    if (openSheet) {
      openSheet.removeAttribute('data-open');
      syncScrollLock();
    }
  });

  // 开关：按钮切换隐藏 input，可触发表单自动提交
  document.addEventListener('click', (event) => {
    const sw = (event.target as HTMLElement | null)?.closest<HTMLElement>('[data-switch]');
    if (!sw) return;
    event.preventDefault();
    const input = sw.querySelector<HTMLInputElement>('input[type="checkbox"]');
    if (!input) return;
    input.checked = !input.checked;
    sw.setAttribute('aria-checked', String(input.checked));
    sw.dataset.state = input.checked ? 'checked' : 'unchecked';
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });

  // 点赞 / 收藏：同一个接口 POST /api/engagement
  document.addEventListener('click', (event) => {
    const button = (event.target as HTMLElement | null)?.closest<HTMLElement>('[data-engagement]');
    if (!button || button.dataset.busy === 'true') return;
    event.preventDefault();

    const action = button.dataset.engagement;
    const articleId = button.dataset.articleId;
    if (!action || !articleId) return;

    // 未登录：直接带去登录页，保留回跳地址
    if (button.dataset.authenticated === 'false') {
      const redirect = encodeURIComponent(window.location.pathname + window.location.search);
      window.location.href = `${button.dataset.loginPath ?? '/login'}?redirect=${redirect}`;
      return;
    }

    void toggleEngagement(button, action, articleId);
  });

  // 表单自动提交（设置页开关）
  document.addEventListener('change', (event) => {
    const input = event.target as HTMLInputElement | null;
    if (!input || input.type !== 'checkbox') return;
    const form = input.closest<HTMLFormElement>('form[data-autosubmit]');
    if (form) void submitAjax(form);
  });

  // 异步表单
  document.addEventListener('submit', (event) => {
    const form = event.target as HTMLFormElement | null;
    if (!form || !form.matches('form[data-ajax-form]')) return;
    // 页面自己接管的表单（如系统设置页需要组装 JSON）交给页面脚本，
    // 否则两边各发一次请求，会出现「一成一败」的两个矛盾提示。
    if (form.dataset.ajaxOwner === 'page') return;
    event.preventDefault();
    void submitAjax(form);
  });

  // Tabs（原生，无 URL）
  qsa<HTMLElement>('[data-tabs]').forEach((tabs) => {
    tabs.addEventListener('click', (event) => {
      const button = (event.target as HTMLElement | null)?.closest<HTMLElement>('[data-tabs-trigger]');
      if (!button || !tabs.contains(button)) return;
      const value = button.getAttribute('data-tabs-trigger');
      qsa<HTMLElement>('[data-tabs-trigger]', tabs).forEach((el) => {
        const active = el === button;
        el.setAttribute('data-state', active ? 'active' : 'inactive');
        el.setAttribute('aria-selected', String(active));
      });
      qsa<HTMLElement>('[data-tabs-panel]', tabs).forEach((panel) => {
        panel.hidden = panel.getAttribute('data-tabs-panel') !== value;
      });
    });
  });
}

/**
 * 点赞 / 收藏切换。
 *
 * 乐观更新：先切按钮状态与计数，请求失败再回滚。
 * 这样点击手感不依赖网络往返，同时不出现「点了没反应」的空窗。
 */
async function toggleEngagement(
  button: HTMLElement,
  action: string,
  articleId: string,
): Promise<void> {
  const previous = button.dataset.active === 'true';
  const countHost = button.querySelector<HTMLElement>('[data-engagement-count]');
  const previousCount = countHost ? Number(countHost.textContent ?? '0') : 0;

  const apply = (active: boolean, count?: number) => {
    button.dataset.active = active ? 'true' : 'false';
    button.setAttribute('aria-pressed', String(active));
    // 文案（aria-label / 标题）由服务端渲染两套，这里靠 data-active 驱动 CSS 显示
    if (countHost && typeof count === 'number') countHost.textContent = String(count);
  };

  button.dataset.busy = 'true';
  apply(!previous, countHost ? previousCount + (previous ? -1 : 1) : undefined);

  try {
    const response = await fetch('/api/engagement', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'X-Requested-With': 'fetch',
      },
      credentials: 'same-origin',
      body: JSON.stringify({
        articleId,
        action,
        locale: document.documentElement.lang || 'zh',
      }),
    });

    const payload = (await response.json().catch(() => null)) as
      | { ok?: boolean; message?: string; active?: boolean; count?: number }
      | null;

    if (!response.ok || !payload?.ok) {
      apply(previous, previousCount);
      toast(payload?.message ?? '操作失败，请稍后重试', 'error');
      return;
    }

    apply(Boolean(payload.active), payload.count);
    if (payload.message) toast(payload.message, 'success');
  } catch {
    apply(previous, previousCount);
    toast('网络异常，请稍后重试', 'error');
  } finally {
    button.dataset.busy = 'false';
  }
}

async function submitAjax(form: HTMLFormElement): Promise<void> {
  // 并发保护：同一个表单可能同时被通用 submit 委托和页面自己的 submit 监听接管
  // （例如系统设置页），两个请求一起发出去会一个成功一个失败，弹出互相矛盾的提示。
  if (form.dataset.submitting === 'true') return;
  form.dataset.submitting = 'true';

  const submitButton = form.querySelector<HTMLButtonElement>('[type="submit"]');
  // 保留原始 innerHTML：按钮里通常有图标，只改 textContent 会把图标永久丢掉
  const originalHtml = submitButton?.innerHTML;
  if (submitButton) {
    submitButton.disabled = true;
    submitButton.setAttribute('aria-busy', 'true');
    if (form.dataset.loading) {
      submitButton.textContent = form.dataset.loading;
    }
  }

  try {
    const response = await fetch(form.getAttribute('action') || window.location.href, {
      method: form.method || 'POST',
      body: new FormData(form),
      headers: { Accept: 'application/json', 'X-Requested-With': 'fetch' },
      credentials: 'same-origin',
    });

    const payload = (await response.json().catch(() => null)) as
      | {
          ok?: boolean;
          message?: string;
          redirect?: string;
          reload?: boolean;
          errors?: Record<string, string>;
        }
      | null;

    if (payload?.errors) {
      for (const [field, message] of Object.entries(payload.errors)) {
        const host = form.querySelector<HTMLElement>(`[data-error-for="${field}"]`);
        if (host) host.textContent = message;
      }
    }

    if (response.ok && payload?.ok !== false) {
      if (payload?.message) toast(payload.message, 'success');
      if (payload?.redirect) {
        window.location.href = payload.redirect;
        return;
      }
      if (payload?.reload) {
        window.location.reload();
        return;
      }
      if (form.dataset.successClose === 'dialog') {
        form.closest('dialog')?.close();
      }
      if (form.dataset.successReset === 'true') form.reset();
      const successEvent = new CustomEvent('form:success', { detail: { form, payload } });
      form.dispatchEvent(successEvent);
      if (form.dataset.reset === 'true') form.reset();
    } else {
      toast(payload?.message ?? '操作失败，请稍后重试', 'error');
    }
  } catch {
    toast('网络异常，请稍后重试', 'error');
  } finally {
    if (submitButton) {
      submitButton.disabled = false;
      submitButton.removeAttribute('aria-busy');
      if (originalHtml !== undefined) submitButton.innerHTML = originalHtml;
    }
    delete form.dataset.submitting;
  }
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', init, { once: true });
} else {
  init();
}

// 暴露给内联脚本使用
export { init as initInteractions };
