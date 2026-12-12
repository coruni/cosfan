/**
 * 自定义下拉选择器（替代原生 <select>）。
 *
 * 结构约定（Select.astro 与本文件必须一致）：
 *   [data-select]
 *     input[type=hidden][data-select-input]   ← 承载 name/value，提交与脚本都读它
 *     button[data-select-trigger]             ← 触发器，键盘焦点在这里
 *     div[data-select-panel]                  ← 弹出层，role=listbox
 *       div[data-select-option][data-value]   ← 选项，role=option
 *
 * 为什么不用原生 <select>：原生下拉的样式完全由系统绘制（圆角、内边距、
 * 高亮色、暗色模式都不可控），且无法显示图标 / 多行描述。
 */
import { positionPanel, resetPanel, trackPanel } from './popover';

export interface SelectOption {
  value: string;
  label: string;
  disabled?: boolean;
}

/* ------------------------------------------------------------------ 工具 */

function qs<T extends Element>(root: ParentElement, sel: string): T | null {
  return root.querySelector<T>(sel);
}

function parts(el: HTMLElement) {
  return {
    input: qs<HTMLInputElement>(el, '[data-select-input]'),
    trigger: qs<HTMLButtonElement>(el, '[data-select-trigger]'),
    panel: qs<HTMLElement>(el, '[data-select-panel]'),
    label: qs<HTMLElement>(el, '[data-select-label]'),
  };
}

/** 弹窗（top layer）里的面板必须挂进 dialog，否则会被 `<dialog>` 盖住 */
function mountPanel(el: HTMLElement, panel: HTMLElement): void {
  const host = el.closest('dialog') ?? document.body;
  if (panel.parentElement !== host) host.appendChild(panel);
}

function optionNodes(panel: HTMLElement): HTMLElement[] {
  return Array.from(panel.querySelectorAll<HTMLElement>('[data-select-option]'));
}

function setActive(panel: HTMLElement, index: number): void {
  const options = optionNodes(panel).filter((node) => node.dataset.disabled !== 'true');
  options.forEach((node, i) => {
    node.dataset.active = i === index ? 'true' : 'false';
  });
  const active = options[index];
  if (active) {
    active.scrollIntoView({ block: 'nearest' });
    panel.dataset.activeValue = active.dataset.value ?? '';
  }
}

function activeIndex(panel: HTMLElement): number {
  const options = optionNodes(panel).filter((node) => node.dataset.disabled !== 'true');
  const current = panel.dataset.activeValue;
  const found = options.findIndex((node) => node.dataset.value === current);
  return found >= 0 ? found : 0;
}

/* ------------------------------------------------------------------ 状态同步 */

function syncLabel(el: HTMLElement, value: string): void {
  const { label, panel, trigger } = parts(el);
  if (!label || !panel) return;

  const match = optionNodes(panel).find((node) => node.dataset.value === value);
  const placeholder = el.dataset.placeholder ?? '';

  label.textContent = match?.textContent?.trim() || placeholder;
  label.dataset.empty = match ? 'false' : 'true';

  optionNodes(panel).forEach((node) => {
    node.setAttribute('aria-selected', String(node.dataset.value === value));
  });

  el.dataset.value = value;
  trigger?.setAttribute('aria-expanded', String(panel.dataset.open === 'true'));
}

/** 写入值并（可选）派发事件，让表单 / 其它脚本感知 */
export function setValue(el: HTMLElement, value: string, silent = true): void {
  const { input } = parts(el);
  if (!input) return;

  const changed = input.value !== value;
  input.value = value;
  syncLabel(el, value);

  if (!silent && changed) {
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }
}

export function getValue(el: HTMLElement): string {
  return parts(el).input?.value ?? '';
}

/** 重建选项（作品 → 角色级联、内联新建后追加等场景） */
export function setOptions(
  el: HTMLElement,
  options: SelectOption[],
  value?: string,
  placeholder?: string,
): void {
  const { panel } = parts(el);
  if (!panel) return;

  if (placeholder !== undefined) el.dataset.placeholder = placeholder;

  panel.innerHTML = '';
  for (const option of options) {
    const node = document.createElement('div');
    node.setAttribute('role', 'option');
    node.dataset.selectOption = '';
    node.dataset.value = option.value;
    if (option.disabled) node.dataset.disabled = 'true';
    node.className = OPTION_CLASS;
    node.textContent = option.label;
    panel.appendChild(node);
  }

  setValue(el, value ?? '', true);
}

/* ------------------------------------------------------------------ 打开 / 关闭 */

function close(el: HTMLElement, focusTrigger = false): void {
  const { panel, trigger } = parts(el);
  if (!panel) return;
  panel.dataset.open = 'false';
  el.dataset.open = 'false';
  trigger?.setAttribute('aria-expanded', 'false');
  delete panel.dataset.activeValue;
  resetPanel(panel);
  if (focusTrigger) trigger?.focus();
}

function open(el: HTMLElement): void {
  // 互斥：同一时间只开一个
  document.querySelectorAll<HTMLElement>('[data-select][data-open="true"]').forEach((other) => {
    if (other !== el) close(other);
  });

  const { panel, input } = parts(el);
  if (!panel) return;

  mountPanel(el, panel);
  panel.dataset.open = 'true';
  el.dataset.open = 'true';
  parts(el).trigger?.setAttribute('aria-expanded', 'true');

  // 打开时把当前选中项设为高亮
  const current = input?.value ?? '';
  const options = optionNodes(panel).filter((node) => node.dataset.disabled !== 'true');
  const index = options.findIndex((node) => node.dataset.value === current);
  setActive(panel, index >= 0 ? index : 0);

  positionPanel(parts(el).trigger ?? el, panel, { align: 'start', matchWidth: true });
}

/* ------------------------------------------------------------------ 事件绑定 */

const OPTION_CLASS =
  'relative flex cursor-pointer items-center gap-2 rounded-sm px-2 py-1.5 text-sm outline-none select-none data-[active=true]:bg-accent data-[active=true]:text-accent-foreground data-[disabled=true]:pointer-events-none data-[disabled=true]:opacity-50';

export function initSelect(el: HTMLElement): void {
  if (el.dataset.ready === 'true') return;
  el.dataset.ready = 'true';

  const { trigger, panel, input } = parts(el);
  if (!trigger || !panel) return;

  mountPanel(el, panel);
  trackPanel(trigger, panel, { align: 'start', matchWidth: true });
  syncLabel(el, input?.value ?? '');

  trigger.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    if (trigger.disabled) return;
    if (el.dataset.open === 'true') close(el);
    else open(el);
  });

  trigger.addEventListener('keydown', (event) => {
    const isOpen = el.dataset.open === 'true';
    const options = optionNodes(panel).filter((node) => node.dataset.disabled !== 'true');

    switch (event.key) {
      case 'ArrowDown':
      case 'ArrowUp': {
        event.preventDefault();
        if (!isOpen) {
          open(el);
          return;
        }
        const step = event.key === 'ArrowDown' ? 1 : -1;
        const next = (activeIndex(panel) + step + options.length) % options.length;
        setActive(panel, next);
        return;
      }
      case 'Home':
      case 'End': {
        if (!isOpen) return;
        event.preventDefault();
        setActive(panel, event.key === 'Home' ? 0 : options.length - 1);
        return;
      }
      case 'Enter':
      case ' ': {
        event.preventDefault();
        if (!isOpen) {
          open(el);
          return;
        }
        const node = options[activeIndex(panel)];
        if (node) pick(el, node.dataset.value ?? '');
        return;
      }
      case 'Escape': {
        if (!isOpen) return;
        event.preventDefault();
        close(el, true);
        return;
      }
      case 'Tab': {
        if (isOpen) close(el);
        return;
      }
      default:
        return;
    }
  });

  panel.addEventListener('click', (event) => {
    const node = (event.target as HTMLElement | null)?.closest<HTMLElement>('[data-select-option]');
    if (!node) return;
    event.preventDefault();
    event.stopPropagation();
    if (node.dataset.disabled === 'true') return;
    pick(el, node.dataset.value ?? '');
  });

  panel.addEventListener('mousemove', (event) => {
    const node = (event.target as HTMLElement | null)?.closest<HTMLElement>('[data-select-option]');
    if (!node || node.dataset.disabled === 'true') return;
    const options = optionNodes(panel).filter((item) => item.dataset.disabled !== 'true');
    setActive(panel, options.indexOf(node));
  });
}

function pick(el: HTMLElement, value: string): void {
  setValue(el, value, false);
  close(el, true);
}

/* ------------------------------------------------------------------ 全局关闭 */

let globalBound = false;

function bindGlobal(): void {
  if (globalBound) return;
  globalBound = true;

  document.addEventListener('click', (event) => {
    const target = event.target as HTMLElement | null;
    if (target?.closest('[data-select]')) return;
    document.querySelectorAll<HTMLElement>('[data-select][data-open="true"]').forEach((el) => {
      close(el);
    });
  });

  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    document.querySelectorAll<HTMLElement>('[data-select][data-open="true"]').forEach((el) => {
      close(el, true);
    });
  });
}

/* ------------------------------------------------------------------ 初始化 */

export function initSelects(root: ParentNode = document): void {
  bindGlobal();
  root.querySelectorAll<HTMLElement>('[data-select]').forEach(initSelect);
}

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => initSelects(), { once: true });
  } else {
    initSelects();
  }
}
