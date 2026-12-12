/**
 * 自定义下拉选择器（替代原生 <select>）。
 *
 * 结构约定（Select.astro / createSelect() 与本文件必须一致）：
 *   [data-select]
 *     input[type=hidden][data-select-input]   ← 承载 name/value，提交与脚本都读它
 *     button[data-select-trigger]             ← 触发器，键盘焦点在这里
 *     div[data-select-panel]                  ← 弹出层，role=listbox
 *       div[data-select-option][data-value]   ← 选项，role=option
 *
 * 为什么不用原生 <select>：原生下拉的样式完全由系统绘制（圆角、内边距、
 * 高亮色、暗色模式都不可控），且无法显示图标 / 多行描述。
 */
import { cn } from '@/lib/utils';
import {
  SELECT_CARET_HTML,
  SELECT_OPTION_CLASS,
  SELECT_PANEL_CLASS,
  SELECT_TRIGGER_CLASS,
} from '@/lib/select-styles';
import { positionPanel, resetPanel, trackPanel } from './popover';

export interface SelectOption {
  value: string;
  label: string;
  disabled?: boolean;
}

/* ------------------------------------------------------------------ 工具 */

function qs<T extends Element>(root: HTMLElement, sel: string): T | null {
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

function optionNodes(panel: HTMLElement): HTMLElement[] {
  return Array.from(panel.querySelectorAll<HTMLElement>('[data-select-option]'));
}

function enabledOptions(panel: HTMLElement): HTMLElement[] {
  return optionNodes(panel).filter((node) => node.dataset.disabled !== 'true');
}

function setActive(panel: HTMLElement, index: number): void {
  const options = enabledOptions(panel);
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
  const options = enabledOptions(panel);
  const current = panel.dataset.activeValue;
  const found = options.findIndex((node) => node.dataset.value === current);
  return found >= 0 ? found : 0;
}

/* ------------------------------------------------------------------ 状态同步 */

function syncLabel(el: HTMLElement, value: string): void {
  const { label, panel } = parts(el);
  if (!label || !panel) return;

  const match = optionNodes(panel).find((node) => node.dataset.value === value);
  const placeholder = el.dataset.placeholder ?? '';

  label.textContent = match?.textContent?.trim() || placeholder;
  label.dataset.empty = match ? 'false' : 'true';

  optionNodes(panel).forEach((node) => {
    node.setAttribute('aria-selected', String(node.dataset.value === value));
  });

  el.dataset.value = value;
}

/** 写入值并（可选）派发事件，让表单 / 其它脚本感知 */
export function setValue(el: HTMLElement, value: string, silent = true): void {
  const { input, trigger, panel } = parts(el);
  if (!input) return;

  const changed = input.value !== value;
  input.value = value;
  syncLabel(el, value);
  trigger?.setAttribute('aria-expanded', String(panel?.dataset.open === 'true'));

  if (!silent && changed) {
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }
}

export function getValue(el: HTMLElement): string {
  return parts(el).input?.value ?? '';
}

/** 把焦点给到触发器（替代原生 select.focus()） */
export function focusSelect(el: HTMLElement): void {
  parts(el).trigger?.focus();
}

function makeOptionNode(option: SelectOption): HTMLElement {
  const node = document.createElement('div');
  node.setAttribute('role', 'option');
  node.dataset.selectOption = '';
  node.dataset.value = option.value;
  node.dataset.active = 'false';
  node.setAttribute('aria-selected', 'false');
  if (option.disabled) node.dataset.disabled = 'true';
  node.className = SELECT_OPTION_CLASS;
  node.textContent = option.label;
  return node;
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

  panel.replaceChildren(...options.map(makeOptionNode));
  setValue(el, value ?? '', true);
}

/** 追加 / 更新一个选项并（默认）选中它 */
export function upsertOption(el: HTMLElement, option: SelectOption, select = true): void {
  const { panel } = parts(el);
  if (!panel) return;

  const existing = optionNodes(panel).find((node) => node.dataset.value === option.value);
  if (existing) {
    existing.textContent = option.label;
  } else {
    panel.appendChild(makeOptionNode(option));
  }

  if (select) setValue(el, option.value, true);
}

/* ------------------------------------------------------------------ 动态创建 */

export interface CreateSelectConfig {
  options?: SelectOption[];
  value?: string;
  placeholder?: string;
  name?: string;
  id?: string;
  /** 追加到根节点的 class（默认已含 relative w-full） */
  class?: string;
  /** 写到隐藏 input 上的额外属性，如 data-f="type" */
  inputAttrs?: Record<string, string>;
}

/**
 * 运行期构造一个与 `Select.astro` 结构一致的下拉。
 * 返回的节点尚未初始化，调用方插入 DOM 后需 `initSelect(node)`（或 `initSelects(宿主)`）。
 */
export function createSelect(config: CreateSelectConfig = {}): HTMLElement {
  const {
    options = [],
    value = '',
    placeholder = '',
    name,
    id,
    class: className,
    inputAttrs = {},
  } = config;

  const root = document.createElement('div');
  root.dataset.select = '';
  if (name) root.dataset.selectName = name;
  root.dataset.placeholder = placeholder;
  root.dataset.value = value;
  root.dataset.open = 'false';
  root.className = cn('relative w-full', className);

  const input = document.createElement('input');
  input.type = 'hidden';
  if (name) input.name = name;
  input.value = value;
  input.dataset.selectInput = '';
  for (const [key, attrValue] of Object.entries(inputAttrs)) {
    input.setAttribute(key, attrValue);
  }

  const trigger = document.createElement('button');
  trigger.type = 'button';
  if (id) trigger.id = id;
  trigger.dataset.selectTrigger = '';
  trigger.setAttribute('aria-haspopup', 'listbox');
  trigger.setAttribute('aria-expanded', 'false');
  trigger.className = SELECT_TRIGGER_CLASS;
  trigger.innerHTML = `<span data-select-label data-empty="${value ? 'false' : 'true'}" class="truncate data-[empty=true]:text-muted-foreground">${placeholder}</span>${SELECT_CARET_HTML}`;

  const panel = document.createElement('div');
  panel.dataset.selectPanel = '';
  panel.dataset.open = 'false';
  panel.dataset.positioned = 'false';
  panel.setAttribute('role', 'listbox');
  panel.className = SELECT_PANEL_CLASS;
  panel.style.position = 'fixed';
  panel.append(...options.map(makeOptionNode));

  root.append(input, trigger, panel);
  return root;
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

  const { panel, input, trigger } = parts(el);
  if (!panel || !trigger) return;

  panel.dataset.open = 'true';
  el.dataset.open = 'true';
  trigger.setAttribute('aria-expanded', 'true');

  // 打开时把当前选中项设为高亮
  const current = input?.value ?? '';
  const options = enabledOptions(panel);
  const index = options.findIndex((node) => node.dataset.value === current);
  setActive(panel, index >= 0 ? index : 0);

  positionPanel(trigger, panel, { align: 'start', matchWidth: true });
}

/* ------------------------------------------------------------------ 事件绑定 */

export function initSelect(el: HTMLElement): void {
  if (el.dataset.ready === 'true') return;
  el.dataset.ready = 'true';

  const { trigger, panel, input } = parts(el);
  if (!trigger || !panel) return;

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
    const options = enabledOptions(panel);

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
    setActive(panel, enabledOptions(panel).indexOf(node));
  });
}

function pick(el: HTMLElement, value: string): void {
  setValue(el, value, false);
  close(el, true);
}

/* ------------------------------------------------------------------ 全局关闭 */

let globalBound = false;

/**
 * 判断一次点击是否应该算作「落在某个下拉内部」。
 *
 * 除了 target 本身在 [data-select] 里，还要处理 label 转发的情况：
 * `<Label for="categoryId">` 的 for 指向的是 Select 内部的
 * button[data-select-trigger]，点 label 时浏览器会把 click 再转发给 button。
 * 转发前的那一次 click，target 是 label（在 [data-select] 之外），
 * 若此时按「外部点击」关掉面板，紧接着转发来的 click 又会把它重新打开，
 * 表现为「label 被当成触发器」——点了看着没反应，或者状态错乱。
 * 所以 label[for] 指向的若是下拉内部的元素，这次点击也按内部处理。
 */
function isInsideSelect(target: HTMLElement | null): boolean {
  if (!target) return false;
  if (target.closest('[data-select]')) return true;

  const label = target.closest('label');
  if (!label) return false;
  // for 指向的控件若被包在某个 [data-select] 里，这次点击属于该下拉
  const targetId = label.getAttribute('for');
  if (!targetId) return false;
  return Boolean(document.getElementById(targetId)?.closest('[data-select]'));
}

function bindGlobal(): void {
  if (globalBound) return;
  globalBound = true;

  document.addEventListener('click', (event) => {
    const target = event.target as HTMLElement | null;
    if (isInsideSelect(target)) return;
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
