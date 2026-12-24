/**
 * 可输入检索的下拉选择器（combobox，替代原生 <select>）。
 *
 * 结构约定（Select.astro / createSelect() 与本文件必须一致）：
 *   [data-select][data-placeholder][data-value][data-label][data-open]
 *     input[type=hidden][data-select-input]   ← 承载 name/value，提交与脚本都读它
 *     input[type=text][data-select-trigger]   ← 可见输入框 / 键盘焦点 / 输入即过滤
 *     span[aria-hidden][data-select-caret]    ← 右侧尖角（视觉层，pointer-events-none）
 *     div[data-select-panel][role=listbox]
 *       div[data-select-option][data-value]   ← 选项，role=option
 *       div[data-select-empty]                ← 无匹配提示
 *
 * 为什么不用原生 <select>：原生下拉的样式完全由系统绘制（圆角、内边距、
 * 高亮色、暗色模式都不可控），且无法显示图标 / 多行描述，更无法检索。
 *
 * 值的语义：可见输入框里的文本只是「标签」，真正提交的是隐藏 input 的 value。
 * 用户输入内容若没有点选具体选项，失焦 / Esc 会回退到上一次的有效选择，
 * 因此不会把随手打的字符串提交上去。
 */
import { cn } from '@/lib/utils';
import {
  SELECT_CARET_CLASS,
  SELECT_CARET_HTML,
  SELECT_EMPTY_CLASS,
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

let uid = 0;

function qs<T extends Element>(root: HTMLElement, sel: string): T | null {
  return root.querySelector<T>(sel);
}

function parts(el: HTMLElement) {
  return {
    /** 隐藏 input：真正的表单值 */
    input: qs<HTMLInputElement>(el, '[data-select-input]'),
    /** 可见输入框：既负责显示标签，也负责输入检索 */
    trigger: qs<HTMLInputElement>(el, '[data-select-trigger]'),
    panel: qs<HTMLElement>(el, '[data-select-panel]'),
    empty: qs<HTMLElement>(el, '[data-select-empty]'),
    caret: qs<HTMLElement>(el, '[data-select-caret]'),
  };
}

function optionNodes(panel: HTMLElement): HTMLElement[] {
  return Array.from(panel.querySelectorAll<HTMLElement>('[data-select-option]'));
}

/**
 * 当前高亮选项节点缓存（按面板）。
 * 下拉可能带 100~200 个选项，鼠标在面板上移动时若每次都遍历全部节点清除高亮，
 * 会造成明显掉帧；这里只切换「旧高亮 → 新高亮」两个节点。
 */
const activeNodes = new WeakMap<HTMLElement, HTMLElement | null>();

/** 当前可见且可选的选项（过滤掉检索隐藏项与 disabled 项） */
function visibleOptions(panel: HTMLElement): HTMLElement[] {
  return optionNodes(panel).filter(
    (node) => node.dataset.hidden !== 'true' && node.dataset.disabled !== 'true',
  );
}

function setActiveNode(el: HTMLElement, panel: HTMLElement, node: HTMLElement | null): void {
  const previous = activeNodes.get(panel);
  if (previous && previous !== node) previous.dataset.active = 'false';

  const trigger = parts(el).trigger;
  if (!node) {
    activeNodes.delete(panel);
    delete panel.dataset.activeValue;
    trigger?.removeAttribute('aria-activedescendant');
    return;
  }

  activeNodes.set(panel, node);
  node.dataset.active = 'true';
  node.scrollIntoView({ block: 'nearest' });
  panel.dataset.activeValue = node.dataset.value ?? '';
  if (trigger && node.id) trigger.setAttribute('aria-activedescendant', node.id);
}

/** 高亮第 index 个可见选项；index < 0 表示清空高亮 */
function setActive(el: HTMLElement, index: number): void {
  const { panel } = parts(el);
  if (!panel) return;
  const active = index >= 0 ? visibleOptions(panel)[index] ?? null : null;
  setActiveNode(el, panel, active);
}

function activeIndex(el: HTMLElement): number {
  const { panel } = parts(el);
  if (!panel) return 0;
  const options = visibleOptions(panel);
  const found = options.findIndex((node) => node.dataset.value === panel.dataset.activeValue);
  return found >= 0 ? found : 0;
}

function defaultEmptyText(): string {
  return document.documentElement.lang.toLowerCase().startsWith('zh') ? '无匹配项' : 'No matches';
}

function makeEmptyNode(): HTMLElement {
  const node = document.createElement('div');
  node.dataset.selectEmpty = '';
  node.hidden = true;
  node.className = SELECT_EMPTY_CLASS;
  return node;
}

/** 面板与选项的 id 用于 aria-controls / aria-activedescendant */
function hydrateIds(el: HTMLElement): void {
  const { panel, trigger } = parts(el);
  if (!panel || !trigger) return;

  if (!panel.id) panel.id = `select-panel-${++uid}`;
  trigger.setAttribute('aria-controls', panel.id);
  optionNodes(panel).forEach((node, index) => {
    if (!node.id) node.id = `${panel.id}-opt-${index}`;
  });
}

function ensureEmpty(el: HTMLElement): void {
  const { panel } = parts(el);
  if (!panel) return;

  let node = panel.querySelector<HTMLElement>('[data-select-empty]');
  if (!node) {
    node = makeEmptyNode();
    panel.appendChild(node);
  }
  if (!node.textContent?.trim()) {
    node.textContent = el.dataset.emptyText?.trim() || defaultEmptyText();
  }
}

/**
 * 按关键字过滤选项。空关键字时全部显示。
 * 返回可见（命中）选项数量。
 */
function filterPanel(el: HTMLElement, query: string): number {
  const { panel, empty } = parts(el);
  if (!panel) return 0;

  const needle = query.trim().toLowerCase();
  let matched = 0;

  optionNodes(panel).forEach((node) => {
    const text = (node.dataset.text ?? node.textContent ?? '').toLowerCase();
    const hit = !needle || text.includes(needle);
    if (node.dataset.hidden !== String(!hit)) node.dataset.hidden = String(!hit);
    if (hit) matched += 1;
  });

  const target = empty ?? panel.querySelector<HTMLElement>('[data-select-empty]');
  if (target) target.hidden = matched > 0;

  return matched;
}

/* ------------------------------------------------------------------ 状态同步 */

/**
 * 把标签写回可见输入框，并记录「已提交值 / 标签」。
 * 只做 DOM 同步，不派发事件。
 */
function paint(el: HTMLElement, value: string): void {
  const { trigger, panel, input } = parts(el);
  if (!trigger || !panel || !input) return;

  const match = optionNodes(panel).find((node) => node.dataset.value === value);
  // 允许自由输入时，值可能不在选项里；此时沿用上一次记录的标签，
  // 否则 setOptions() / setValue() 会把用户刚填的新名字清空。
  const previousValue = el.dataset.value ?? '';
  const previousLabel = el.dataset.label ?? '';
  const label =
    match?.textContent?.trim() ?? (value && value === previousValue ? previousLabel : '');

  el.dataset.value = value;
  el.dataset.label = label;
  trigger.value = label;
  trigger.placeholder = el.dataset.placeholder ?? '';
  trigger.dataset.empty = match ? 'false' : 'true';

  optionNodes(panel).forEach((node) => {
    node.setAttribute('aria-selected', String(node.dataset.value === value));
  });
}

/** 写入值并（可选）派发事件，让表单 / 其它脚本感知 */
export function setValue(el: HTMLElement, value: string, silent = true): void {
  const { input, trigger } = parts(el);
  if (!input) return;

  const changed = input.value !== value;
  input.value = value;
  paint(el, value);
  trigger?.setAttribute('aria-expanded', String(el.dataset.open === 'true'));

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
  node.dataset.text = option.label.toLowerCase();
  node.dataset.active = 'false';
  node.dataset.hidden = 'false';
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

  remoteSearches.get(el)?.invalidate();
  panel.replaceChildren(...options.map(makeOptionNode), makeEmptyNode());
  activeNodes.delete(panel);
  hydrateIds(el);
  ensureEmpty(el);
  setValue(el, value ?? '', true);

  // 面板开着时（级联重建）让列表与当前关键字保持一致
  if (el.dataset.open === 'true') {
    filterPanel(el, el.dataset.searchable === 'false' ? '' : (parts(el).trigger?.value ?? ''));
  }
}

/** 追加 / 更新一个选项并（默认）选中它 */
export function upsertOption(el: HTMLElement, option: SelectOption, select = true): void {
  remoteSearches.get(el)?.invalidate();
  const { panel } = parts(el);
  if (!panel) return;

  const existing = optionNodes(panel).find((node) => node.dataset.value === option.value);
  if (existing) {
    existing.textContent = option.label;
    existing.dataset.text = option.label.toLowerCase();
  } else {
    const node = makeOptionNode(option);
    const empty = panel.querySelector<HTMLElement>('[data-select-empty]');
    if (empty) empty.before(node);
    else panel.appendChild(node);
  }

  hydrateIds(el);
  if (select) setValue(el, option.value, true);
  else if (el.dataset.open === 'true') filterPanel(el, '');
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
  /** 远程检索或允许自定义时默认可输入，固定选项默认只读 */
  searchable?: boolean;
  /** 「无匹配项」文案，默认按 <html lang> 取中英 */
  emptyText?: string;
  /** 远程检索接口；输入时按 `<url>?q=关键词` 拉取选项 */
  remote?: string;
  /** 远程检索使用的查询参数名，默认 q */
  remoteParam?: string;
  /** 允许把未命中选项的输入作为值提交 */
  allowCustom?: boolean;
}

/**
 * 运行期构造一个与 `Select.astro` 结构一致的可检索下拉。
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
    emptyText,
    remote,
    remoteParam = 'q',
    allowCustom = false,
    searchable = Boolean(remote || allowCustom),
  } = config;

  const root = document.createElement('div');
  root.dataset.select = '';
  if (name) root.dataset.selectName = name;
  root.dataset.placeholder = placeholder;
  root.dataset.value = value;
  root.dataset.open = 'false';
  root.dataset.searchable = String(searchable);
  if (emptyText) root.dataset.emptyText = emptyText;
  if (remote) root.dataset.remote = remote;
  root.dataset.remoteParam = remoteParam;
  if (allowCustom) root.dataset.allowCustom = 'true';
  root.className = cn('relative w-full', className);

  const input = document.createElement('input');
  input.type = 'hidden';
  if (name) input.name = name;
  input.value = value;
  input.dataset.selectInput = '';
  for (const [key, attrValue] of Object.entries(inputAttrs)) {
    input.setAttribute(key, attrValue);
  }

  const trigger = document.createElement('input');
  trigger.type = 'text';
  if (id) trigger.id = id;
  trigger.dataset.selectTrigger = '';
  trigger.autocomplete = 'off';
  trigger.spellcheck = false;
  trigger.readOnly = !searchable;
  trigger.setAttribute('role', 'combobox');
  trigger.setAttribute('aria-haspopup', 'listbox');
  trigger.setAttribute('aria-expanded', 'false');
  if (!searchable) trigger.inputMode = 'none';
  trigger.setAttribute('aria-autocomplete', searchable ? 'list' : 'none');
  trigger.className = SELECT_TRIGGER_CLASS;
  trigger.placeholder = placeholder;

  const caret = document.createElement('span');
  caret.dataset.selectCaret = '';
  caret.className = SELECT_CARET_CLASS;
  caret.innerHTML = SELECT_CARET_HTML;

  const panel = document.createElement('div');
  panel.dataset.selectPanel = '';
  panel.dataset.open = 'false';
  panel.dataset.positioned = 'false';
  panel.setAttribute('role', 'listbox');
  panel.className = SELECT_PANEL_CLASS;
  panel.style.position = 'fixed';
  panel.append(...options.map(makeOptionNode), makeEmptyNode());

  root.append(input, trigger, caret, panel);
  return root;
}

/* ------------------------------------------------------------------ 打开 / 关闭 */

/**
 * 允许自由输入的下拉：把输入框里未命中选项的文本提交为值。
 * 命中已有选项（按 value 或标签）时提交该选项的 value。
 * 返回是否真的写入了新值。
 */
function commitCustomValue(el: HTMLElement): boolean {
  const { panel, trigger, input } = parts(el);
  if (!panel || !trigger || !input) return false;

  const text = trigger.value.trim();
  if (!text) return false;
  // 与当前标签相同，说明用户没有改动
  if (text === (el.dataset.label ?? '')) return false;

  const match = optionNodes(panel).find(
    (node) =>
      node.dataset.value === text ||
      (node.textContent ?? '').trim().toLowerCase() === text.toLowerCase(),
  );

  const value = match?.dataset.value ?? text;
  const label = match?.textContent?.trim() ?? text;
  if (input.value === value && el.dataset.label === label) return false;

  input.value = value;
  el.dataset.value = value;
  el.dataset.label = label;
  trigger.dataset.empty = match ? 'false' : 'true';
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.dispatchEvent(new Event('change', { bubbles: true }));
  return true;
}

function close(el: HTMLElement, focusTrigger = false, commitCustom = false): void {
  const { panel, trigger } = parts(el);
  if (!panel) return;

  // 外部点击 / Tab 视为「填好了」：自由输入模式下把没点选的文本落成值。
  // Esc 不走这里（调用方传 false），仍保持「取消并回退」的语义。
  if (commitCustom && el.dataset.open === 'true' && el.dataset.allowCustom === 'true') {
    commitCustomValue(el);
  }

  panel.dataset.open = 'false';
  el.dataset.open = 'false';
  trigger?.setAttribute('aria-expanded', 'false');
  const previousActive = activeNodes.get(panel);
  if (previousActive) previousActive.dataset.active = 'false';
  activeNodes.delete(panel);
  trigger?.removeAttribute('aria-activedescendant');
  delete panel.dataset.activeValue;
  resetPanel(panel);

  // 收起时恢复「标签」显示，并清掉检索留下的隐藏态
  const remote = remoteSearches.get(el);
  if (remote) remote.reset();
  else filterPanel(el, '');
  if (trigger) {
    trigger.value = el.dataset.label ?? '';
    trigger.placeholder = el.dataset.placeholder ?? '';
  }

  if (focusTrigger) trigger?.focus();
}

/**
 * 展开面板。
 * keepQuery=true 用于「边输入边展开」：保留用户刚敲的字并据此过滤。
 */
function open(el: HTMLElement, keepQuery = false): void {
  // 互斥：同一时间只开一个。切到另一个字段时，前一个的自由输入视为已填好。
  document.querySelectorAll<HTMLElement>('[data-select][data-open="true"]').forEach((other) => {
    if (other !== el) close(other, false, true);
  });

  const { panel, trigger, input } = parts(el);
  if (!panel || !trigger || trigger.disabled) return;

  panel.dataset.open = 'true';
  el.dataset.open = 'true';
  trigger.setAttribute('aria-expanded', 'true');

  const searchable = el.dataset.searchable !== 'false';

  if (searchable && !keepQuery) {
    // 展开即清空输入框，把已选项降级成占位提示——用户可以直接敲字检索
    const label = el.dataset.label ?? '';
    trigger.value = '';
    trigger.placeholder = label || (el.dataset.placeholder ?? '');
  }

  filterPanel(el, searchable ? trigger.value : '');

  // 有检索词时高亮第一个命中项，否则定位到当前选中项
  const options = visibleOptions(panel);
  const current = input?.value ?? '';
  const selected = options.findIndex((node) => node.dataset.value === current);
  setActive(el, searchable && trigger.value.trim() ? 0 : Math.max(0, selected));

  positionPanel(trigger, panel, { align: 'start', matchWidth: true });
  if (!keepQuery && el.dataset.loadOnOpen === 'true') remoteSearches.get(el)?.search();
}

function pick(el: HTMLElement, value: string): void {
  setValue(el, value, false);
  close(el);
}

/* ------------------------------------------------------------------ 远程检索 */

interface RemoteSearch {
  search: () => void;
  reset: () => void;
  invalidate: () => void;
  retry: () => boolean;
}

const remoteSearches = new WeakMap<HTMLElement, RemoteSearch>();

function bindRemote(el: HTMLElement, trigger: HTMLInputElement, panel: HTMLElement): void {
  const zh = document.documentElement.lang.startsWith('zh');
  const caret = parts(el).caret;
  const cache = new Map<string, { expires: number; options: SelectOption[] }>();
  const status = document.createElement('div');
  status.className = SELECT_EMPTY_CLASS;
  status.setAttribute('role', 'status');
  status.setAttribute('aria-live', 'polite');
  let original: HTMLElement[] | undefined;
  let timer: number | undefined;
  let request: AbortController | undefined;

  function cancel(): void {
    window.clearTimeout(timer);
    request?.abort();
    request = undefined;
    trigger.removeAttribute('aria-busy');
    if (caret) delete caret.dataset.loading;
    status.remove();
  }

  function reset(): void {
    cancel();
    if (original) {
      panel.replaceChildren(...original);
      original = undefined;
      activeNodes.delete(panel);
      const value = getValue(el);
      const selected = optionNodes(panel).find(node => node.dataset.value === value);
      if (value && !selected && el.dataset.label) {
        const option = makeOptionNode({ value, label: el.dataset.label });
        option.id = `select-result-${++uid}`;
        panel.prepend(option);
      }
      for (const node of optionNodes(panel)) {
        node.setAttribute('aria-selected', String(node.dataset.value === value));
      }
    }
    filterPanel(el, '');
  }

  function message(text: string): void {
    const empty = parts(el).empty;
    if (empty) empty.hidden = true;
    status.textContent = text;
    panel.appendChild(status);
    positionPanel(trigger, panel);
  }

  function display(options: SelectOption[], query: string): void {
    cancel();
    if (!original) {
      const active = activeNodes.get(panel);
      if (active) active.dataset.active = 'false';
      original = Array.from(panel.children) as HTMLElement[];
    }
    const current = getValue(el);
    const nodes = options.map(option => {
      const node = makeOptionNode(option);
      node.setAttribute('aria-selected', String(option.value === current));
      return node;
    });
    panel.replaceChildren(...nodes, makeEmptyNode());
    activeNodes.delete(panel);
    hydrateIds(el);
    ensureEmpty(el);
    // 服务端也会命中别名，按主名称再过滤会隐藏这些结果。
    filterPanel(el, '');
    const selected = query ? -1 : options.findIndex(option => option.value === current);
    setActive(el, Math.max(0, selected));
    positionPanel(trigger, panel);
  }

  async function run(url: URL, query: string): Promise<void> {
    const controller = new AbortController();
    request = controller;
    const timeout = window.setTimeout(() => controller.abort(), 8000);
    try {
      const response = await fetch(url, {
        credentials: 'same-origin',
        headers: { Accept: 'application/json' },
        signal: controller.signal,
      });
      if (!response.ok) throw new Error('Search failed');
      const payload = await response.json();
      if (request !== controller) return;
      if (!payload?.ok || !Array.isArray(payload.data)) throw new Error('Invalid response');

      const options: SelectOption[] = [];
      for (const item of payload.data) {
        if (item?.id == null || !item.name) continue;
        const label = item.workName && !url.searchParams.has('workId')
          ? `${item.name} · ${item.workName}`
          : item.name;
        options.push({ value: String(item.id), label });
      }
      if (!query) options.unshift({ value: '', label: '-' });
      if (cache.size >= 20) {
        const oldest = cache.keys().next().value;
        if (oldest) cache.delete(oldest);
      }
      cache.set(url.href, { expires: Date.now() + 30000, options });
      display(options, query);
    } catch {
      if (request !== controller) return;
      cancel();
      message(zh ? '查询失败，点击或按回车重试' : 'Search failed. Tap or press Enter to retry.');
    } finally {
      window.clearTimeout(timeout);
    }
  }

  function search(): void {
    const query = trigger.value.trim();
    if (query) cancel();
    else reset();
    if (!query && el.dataset.loadOnOpen !== 'true') {
      setActive(el, 0);
      positionPanel(trigger, panel);
      return;
    }
    const url = new URL(el.dataset.remote!, window.location.origin);
    if (query) url.searchParams.set(el.dataset.remoteParam || 'q', query);
    const hit = cache.get(url.href);
    if (hit && hit.expires > Date.now()) {
      display(hit.options, query);
      return;
    }

    filterPanel(el, query);
    setActive(el, 0);
    trigger.setAttribute('aria-busy', 'true');
    if (caret) caret.dataset.loading = 'true';
    message(zh ? '搜索中…' : 'Searching…');
    timer = window.setTimeout(() => void run(url, query), query ? 120 : 0);
  }

  trigger.addEventListener('compositionstart', cancel);
  status.addEventListener('mousedown', event => event.preventDefault());
  status.addEventListener('click', () => {
    if (!trigger.hasAttribute('aria-busy')) search();
  });
  remoteSearches.set(el, {
    search,
    reset,
    retry() {
      if (!status.isConnected || trigger.hasAttribute('aria-busy')) return false;
      search();
      return true;
    },
    invalidate() {
      reset();
      cache.clear();
    },
  });
}

/* ------------------------------------------------------------------ 事件绑定 */

export function initSelect(el: HTMLElement): void {
  if (el.dataset.ready === 'true') return;
  el.dataset.ready = 'true';

  const { trigger, panel, input, caret } = parts(el);
  if (!trigger || !panel) return;

  hydrateIds(el);
  ensureEmpty(el);
  trackPanel(trigger, panel, { align: 'start', matchWidth: true });
  paint(el, input?.value ?? '');

  // 右侧箭头：点一下开 / 关，视觉上仍然是「下拉」
  caret?.addEventListener('mousedown', (event) => {
    event.preventDefault();
  });
  caret?.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    if (trigger.disabled) return;
    if (el.dataset.open === 'true') close(el);
    else open(el);
    trigger.focus();
  });

  trigger.addEventListener('click', () => {
    if (trigger.disabled) return;
    if (el.dataset.open !== 'true') open(el);
    else if (trigger.readOnly) close(el);
  });

  // 输入法拼写中不要按拼音字母过滤，等上屏（compositionend）再筛
  let composing = false;
  trigger.addEventListener('compositionstart', () => {
    composing = true;
  });
  function onInput(): void {
    if (!trigger || trigger.disabled || composing || el.dataset.searchable === 'false') return;
    if (el.dataset.open !== 'true') open(el, true);
    const remote = remoteSearches.get(el);
    if (remote) return remote.search();
    filterPanel(el, trigger.value);
    setActive(el, 0);
  }
  trigger.addEventListener('compositionend', () => {
    composing = false;
    onInput();
  });
  trigger.addEventListener('input', onInput);

  trigger.addEventListener('keydown', (event) => {
    // 中文输入法拼写中（拼音未上屏）时，Enter / Esc 属于输入法操作，不要抢
    if (event.isComposing || event.key === 'Process') return;

    const isOpen = el.dataset.open === 'true';
    const options = visibleOptions(panel);

    const key = trigger.readOnly && event.key === ' ' ? 'Enter' : event.key;
    switch (key) {
      case 'ArrowDown':
      case 'ArrowUp': {
        event.preventDefault();
        if (!isOpen) {
          open(el);
          return;
        }
        if (!options.length) return;
        const step = event.key === 'ArrowDown' ? 1 : -1;
        const next = (activeIndex(el) + step + options.length) % options.length;
        setActive(el, next);
        return;
      }
      case 'Enter': {
        event.preventDefault();
        if (!isOpen) {
          open(el);
          return;
        }
        if (remoteSearches.get(el)?.retry()) return;
        if (!options.length && trigger.hasAttribute('aria-busy')) return;
        const node = options[activeIndex(el)];
        if (node) pick(el, node.dataset.value ?? '');
        else if (el.dataset.allowCustom === 'true' && trigger.value.trim()) {
          // 没有可选项时，把用户敲的名字直接落成值
          commitCustomValue(el);
          close(el);
        } else close(el);
        return;
      }
      case 'Escape': {
        if (!isOpen) return;
        event.preventDefault();
        // Esc 关掉面板并回退到已提交的值，避免半截关键字留在框里
        close(el);
        return;
      }
      case 'Tab': {
        if (isOpen) close(el, false, el.dataset.allowCustom === 'true');
        return;
      }
      default:
        return;
    }
  });

  // 面板内按下鼠标时阻止默认行为，焦点留在输入框上，
  // 这样点选选项不会因为先失焦而被回退逻辑打断。
  panel.addEventListener('mousedown', (event) => {
    const node = (event.target as HTMLElement | null)?.closest<HTMLElement>('[data-select-option]');
    if (node) event.preventDefault();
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
    if (!node || node.dataset.disabled === 'true' || node.dataset.hidden === 'true') return;
    // 只切换高亮的两个节点，避免每次移动鼠标都全量遍历选项
    if (activeNodes.get(panel) === node) return;
    setActiveNode(el, panel, node);
  });

  if (el.dataset.remote) bindRemote(el, trigger, panel);
}

/* ------------------------------------------------------------------ 全局关闭 */

let globalBound = false;

/**
 * 判断一次按下是否应该算作「落在某个下拉内部」。
 *
 * 除了 target 本身在 [data-select] 里，还要处理 label 转发的情况：
 * `<Label for="coserId">` 的 for 指向的是下拉内部的可输入触发器，
 * 点 label 时浏览器会把焦点/click 转发给输入框。转发前的那一次点击，
 * target 是 label（在 [data-select] 之外），若此时按「外部点击」关掉面板，
 * 紧接着转发来的 click 又会把它重新打开，表现为状态错乱。
 * 所以 label[for] 指向的若是下拉内部的元素，这次点击也按内部处理。
 */
function isInsideSelect(target: HTMLElement | null): boolean {
  if (!target) return false;
  if (target.closest('[data-select]')) return true;

  const label = target.closest('label');
  if (!label) return false;
  const targetId = label.getAttribute('for');
  if (!targetId) return false;
  return Boolean(document.getElementById(targetId)?.closest('[data-select]'));
}

export function closeAll(commitCustom = false): void {
  document.querySelectorAll<HTMLElement>('[data-select][data-open="true"]').forEach((el) => {
    close(el, false, commitCustom);
  });
}

function bindGlobal(): void {
  if (globalBound) return;
  globalBound = true;

  // 用 pointerdown：面板里的滚动条、空白区域不会被当成「外部点击」误关。
  // 外部点击按「失焦提交」处理，允许自由输入的下拉会落值。
  document.addEventListener('pointerdown', (event) => {
    if (isInsideSelect(event.target as HTMLElement | null)) return;
    closeAll(true);
  });

  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    document.querySelectorAll<HTMLElement>('[data-select][data-open="true"]').forEach((el) => {
      close(el, true);
    });
  });

  // 切到别的窗口 / 失焦时收起，避免面板孤立地挂在页面上（不提交未确认的输入）
  window.addEventListener('blur', () => closeAll(false));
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
