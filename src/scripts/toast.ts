/**
 * Toast 提示 —— 对标 shadcn/ui 的 Sonner 实现（纯原生 DOM，无 React 依赖）。
 *
 * 与 Sonner 对齐的行为：
 *  - `toast(msg)` / `toast.success` / `.error` / `.warning` / `.info` / `.loading` / `.message`
 *  - `toast(title, { description, action, duration, id, closeButton })`
 *  - `toast.promise(promise, { loading, success, error })`
 *  - 右下角堆叠（折叠时只露最上沿，hover 展开）、进出场动画、hover 暂停计时
 *
 * 向后兼容：`toast(msg, 'error')` / `window.toast?.(msg, 'success')` 写法继续有效。
 *
 * 结构约定（样式见 globals.css 的「Toast」段）：
 *   section[data-sonner-toaster] > ol[data-sonner-list] > li[data-sonner-toast]
 *     > div[data-toast-card] > div[data-toast-icon] + div[data-toast-content] + 按钮
 */
import { ICON_PATHS } from '@/components/ui/icon-data';
import { buttonClass } from '@/components/ui/variants';

export type ToastKind = 'default' | 'success' | 'error' | 'warning' | 'info' | 'loading';

export interface ToastAction {
  label: string;
  onClick: (event: MouseEvent) => void;
}

export interface ToastOptions {
  /** 兼容旧调用：toast(msg, 'error') */
  kind?: ToastKind;
  description?: string;
  /** 毫秒；loading 默认不自动关闭 */
  duration?: number;
  id?: string | number;
  action?: ToastAction;
  closeButton?: boolean;
}

export interface ToastPromiseOptions<T> {
  loading: string;
  success: string | ((value: T) => string);
  error: string | ((error: unknown) => string);
  description?: string;
}

/* ------------------------------------------------------------------ 常量 */

const GAP = 14;
const STACK_OFFSET = 14;
const STACK_SCALE = 0.05;
/** 折叠时可见条数 */
const VISIBLE = 3;
const DEFAULT_DURATION = 4000;
/** 数组上限：超出直接丢弃最旧的，避免 DOM 无限增长 */
const MAX_TOASTS = 4;
const LEAVE_MS = 200;

const ICON_OF: Record<ToastKind, string> = {
  default: 'circle-check',
  success: 'circle-check',
  error: 'octagon-x',
  warning: 'triangle-alert',
  info: 'info',
  loading: 'loader-circle',
};

/* ------------------------------------------------------------------ 图标 */

function iconHtml(kind: ToastKind): string {
  const name = ICON_OF[kind] ?? 'circle-check';
  const paths = ICON_PATHS[name as keyof typeof ICON_PATHS] ?? '';
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;
}

/* ------------------------------------------------------------------ 状态 */

interface ToastRecord {
  id: string;
  kind: ToastKind;
  title: string;
  description?: string;
  action?: ToastAction;
  closeButton: boolean;
  duration: number;
  /** 剩余毫秒（hover 暂停用） */
  remaining: number;
  startedAt: number;
  timer: number | null;
  paused: boolean;
  removing: boolean;
  height: number;
  el: HTMLLIElement;
}

const toasts: ToastRecord[] = [];
let rootEl: HTMLElement | null = null;
let listEl: HTMLElement | null = null;
let expanded = false;
let seq = 0;

/* ------------------------------------------------------------------ 容器 */

function ensureToaster(): { root: HTMLElement; list: HTMLElement } {
  if (rootEl?.isConnected && listEl?.isConnected) return { root: rootEl, list: listEl };

  let root = document.querySelector<HTMLElement>('[data-sonner-toaster]');
  if (!root) {
    root = document.createElement('section');
    root.dataset.sonnerToaster = '';
    root.id = 'toaster';
    root.setAttribute('aria-label', 'Notifications');
    root.setAttribute('aria-live', 'polite');
    root.setAttribute('aria-relevant', 'additions text');
    root.setAttribute('aria-atomic', 'false');
    root.tabIndex = -1;
    document.body.appendChild(root);
  }

  let list = root.querySelector<HTMLElement>('[data-sonner-list]');
  if (!list) {
    list = document.createElement('ol');
    list.dataset.sonnerList = '';
    root.appendChild(list);
  }

  rootEl = root;
  listEl = list;

  // hover 展开 + 暂停计时（每次重新绑定前先清掉标记，避免热更新/重挂后失效）
  if (root.dataset.bound !== 'true') {
    root.dataset.bound = 'true';
    root.addEventListener('mouseenter', () => {
      if (!toasts.length) return;
      expanded = true;
      toasts.forEach(pauseTimer);
      updatePositions();
    });
    root.addEventListener('mouseleave', () => {
      expanded = false;
      toasts.forEach(resumeTimer);
      updatePositions();
    });
  }

  return { root, list };
}

/* ------------------------------------------------------------------ 计时 */

function clearTimer(t: ToastRecord): void {
  if (t.timer !== null) {
    window.clearTimeout(t.timer);
    t.timer = null;
  }
}

function startTimer(t: ToastRecord): void {
  if (t.duration === Infinity || t.removing || t.paused) return;
  t.startedAt = Date.now();
  t.timer = window.setTimeout(() => dismiss(t.id), t.remaining);
}

function pauseTimer(t: ToastRecord): void {
  if (t.timer === null || t.paused) return;
  clearTimer(t);
  t.paused = true;
  t.remaining = Math.max(0, t.remaining - (Date.now() - t.startedAt));
}

function resumeTimer(t: ToastRecord): void {
  if (!t.paused) return;
  t.paused = false;
  startTimer(t);
}

/* ------------------------------------------------------------------ 渲染 */

function buildCard(t: ToastRecord, enter: boolean): HTMLElement {
  const card = document.createElement('div');
  card.dataset.toastCard = '';
  if (!enter) card.style.animation = 'none';

  const icon = document.createElement('div');
  icon.dataset.toastIcon = '';
  icon.innerHTML = iconHtml(t.kind);
  card.appendChild(icon);

  const content = document.createElement('div');
  content.dataset.toastContent = '';

  const title = document.createElement('div');
  title.dataset.toastTitle = '';
  title.textContent = t.title;
  content.appendChild(title);

  if (t.description) {
    const description = document.createElement('div');
    description.dataset.toastDescription = '';
    description.textContent = t.description;
    content.appendChild(description);
  }
  card.appendChild(content);

  if (t.action) {
    const button = document.createElement('button');
    button.type = 'button';
    button.dataset.toastAction = '';
    button.className = buttonClass('outline', 'xs');
    button.textContent = t.action.label;
    button.addEventListener('click', (event) => {
      t.action?.onClick(event);
      dismiss(t.id);
    });
    card.appendChild(button);
  }

  if (t.closeButton) {
    const close = document.createElement('button');
    close.type = 'button';
    close.dataset.toastClose = '';
    close.setAttribute('aria-label', 'Close toast');
    close.innerHTML =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>';
    close.addEventListener('click', () => dismiss(t.id));
    card.appendChild(close);
  }

  return card;
}

function renderToast(t: ToastRecord, enter: boolean): void {
  const { el } = t;
  el.dataset.type = t.kind;
  el.setAttribute('role', t.kind === 'error' ? 'alert' : 'status');
  el.replaceChildren(buildCard(t, enter));
}

function updatePositions(): void {
  const count = toasts.length;
  for (let i = 0; i < count; i += 1) {
    const t = toasts[i];
    // 布局尺寸不受 transform 影响，每次重新量最稳（最长 4 条）
    t.height = t.el.offsetHeight;
  }

  for (let i = 0; i < count; i += 1) {
    const t = toasts[i];
    const age = count - 1 - i; // 0 = 最新，贴着右下角
    t.el.style.zIndex = String(i + 1);

    if (expanded) {
      let offset = 0;
      for (let j = i + 1; j < count; j += 1) offset += toasts[j].height + GAP;
      t.el.style.transform = `translateY(${-offset}px) scale(1)`;
      t.el.style.opacity = '1';
      t.el.style.pointerEvents = 'auto';
      t.el.dataset.behind = 'false';
    } else {
      t.el.style.transform = `translateY(${-age * STACK_OFFSET}px) scale(${1 - age * STACK_SCALE})`;
      // 折叠时最多露出 VISIBLE 条（含最前面那条），再往后的透明隐藏
      t.el.style.opacity = age >= VISIBLE ? '0' : '1';
      t.el.style.pointerEvents = age >= VISIBLE ? 'none' : 'auto';
      // 被挡在后面的只留卡片轮廓，内容藏起来，避免露出半截文字
      t.el.dataset.behind = age > 0 ? 'true' : 'false';
    }
  }
}

/* ------------------------------------------------------------------ 增删 */

function dismiss(id: string): void {
  const index = toasts.findIndex((t) => t.id === id);
  if (index < 0) return;
  const t = toasts[index];
  if (t.removing) return;

  t.removing = true;
  clearTimer(t);
  t.el.dataset.leaving = 'true';

  window.setTimeout(() => {
    t.el.remove();
    const i = toasts.indexOf(t);
    if (i >= 0) toasts.splice(i, 1);
    if (!toasts.length) expanded = false;
    updatePositions();
  }, LEAVE_MS);
}

function update(id: string, patch: Partial<Omit<ToastRecord, 'id' | 'el'>>): void {
  const t = toasts.find((item) => item.id === id);
  if (!t) return;

  const durationChanged = patch.duration !== undefined && patch.duration !== t.duration;
  if (patch.kind) t.kind = patch.kind;
  if (patch.title !== undefined) t.title = patch.title;
  if (patch.description !== undefined) t.description = patch.description;
  if (patch.action !== undefined) t.action = patch.action;
  if (patch.duration !== undefined) {
    t.duration = patch.duration;
    t.remaining = patch.duration;
  }

  renderToast(t, false);

  if (durationChanged || patch.kind !== undefined) {
    clearTimer(t);
    t.paused = false;
    startTimer(t);
  }
  updatePositions();
}

interface ToastInit {
  id?: string | number;
  kind: ToastKind;
  title: string;
  description?: string;
  action?: ToastAction;
  closeButton?: boolean;
  duration?: number;
}

function push(init: ToastInit): string {
  const id = init.id !== undefined ? String(init.id) : `toast-${++seq}`;

  if (toasts.some((t) => t.id === id)) {
    update(id, init);
    return id;
  }

  while (toasts.length >= MAX_TOASTS) {
    const oldest = toasts[0];
    clearTimer(oldest);
    oldest.el.remove();
    toasts.shift();
  }

  const duration =
    init.duration ?? (init.kind === 'loading' ? Number.POSITIVE_INFINITY : DEFAULT_DURATION);

  const t: ToastRecord = {
    id,
    kind: init.kind,
    title: init.title,
    description: init.description,
    action: init.action,
    closeButton: init.closeButton ?? false,
    duration,
    remaining: duration,
    startedAt: Date.now(),
    timer: null,
    paused: false,
    removing: false,
    height: 0,
    el: document.createElement('li'),
  };

  t.el.dataset.sonnerToast = '';
  t.el.id = `toast-${id}`;
  renderToast(t, true);

  const { list } = ensureToaster();
  list.appendChild(t.el);
  toasts.push(t);

  // 保持 hover 期间新来的也展开；此时先挂起计时，等鼠标移出再续上
  updatePositions();
  if (expanded) t.paused = true;
  else startTimer(t);

  return id;
}

/* ------------------------------------------------------------------ 去重 */

let lastEmit = { key: '', at: 0, id: '' };

function emit(kind: ToastKind, title: string, options: ToastOptions = {}): string {
  const key = `${kind}|${title}|${options.description ?? ''}`;
  const now = Date.now();
  if (!options.id && key === lastEmit.key && now - lastEmit.at < 1200) {
    return lastEmit.id;
  }
  const id = push({ ...options, kind, title });
  lastEmit = { key, at: now, id };
  return id;
}

/* ------------------------------------------------------------------ 公开 API */

interface ToastFn {
  (message: string, options?: ToastOptions | ToastKind | 'loading'): string;
  success(message: string, options?: ToastOptions): string;
  error(message: string, options?: ToastOptions): string;
  warning(message: string, options?: ToastOptions): string;
  info(message: string, options?: ToastOptions): string;
  loading(message: string, options?: ToastOptions): string;
  message(message: string, options?: ToastOptions): string;
  promise<T>(promise: Promise<T>, options: ToastPromiseOptions<T>): string;
  dismiss(id?: string | number): void;
}

function normalize(options?: ToastOptions | string): ToastOptions {
  if (typeof options === 'string') return { kind: options as ToastKind };
  return options ?? {};
}

const toast = ((message: string, options?: ToastOptions | ToastKind): string => {
  const normalized = normalize(options);
  if (!message) return '';
  return emit(normalized.kind ?? 'default', message, normalized);
}) as ToastFn;

for (const kind of ['success', 'error', 'warning', 'info', 'loading', 'message'] as const) {
  toast[kind] = (message: string, options?: ToastOptions) => {
    if (!message) return '';
    const normalized = normalize(options);
    const resolved: ToastKind = kind === 'message' ? (normalized.kind ?? 'default') : kind;
    return emit(resolved, message, normalized);
  };
}

toast.dismiss = (id?: string | number): void => {
  if (id !== undefined) {
    dismiss(String(id));
    return;
  }
  toasts.forEach((t) => dismiss(t.id));
};

toast.promise = <T,>(promise: Promise<T>, options: ToastPromiseOptions<T>): string => {
  const id = push({
    kind: 'loading',
    title: options.loading,
    description: options.description,
    duration: Number.POSITIVE_INFINITY,
  });

  promise.then(
    (value) => {
      const text = typeof options.success === 'function' ? options.success(value) : options.success;
      update(id, { kind: 'success', title: text, description: options.description, duration: DEFAULT_DURATION });
    },
    (error: unknown) => {
      const text = typeof options.error === 'function' ? options.error(error) : options.error;
      update(id, { kind: 'error', title: text, description: options.description, duration: DEFAULT_DURATION });
    },
  );

  return id;
};

declare global {
  interface Window {
    toast?: ToastFn;
  }
}

if (typeof window !== 'undefined') {
  window.toast = toast;
}

export { toast };
