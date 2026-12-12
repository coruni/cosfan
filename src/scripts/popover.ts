/**
 * 浮层定位工具（Select / Dropdown 共用）。
 *
 * 一律用 position: fixed 贴到触发器旁边：绝对定位会被表格的 overflow-x-auto、
 * 弹窗的 overflow-hidden 裁掉。空间不够时自动上翻，左右夹在视口内。
 */

export interface PositionOptions {
  /** 面板与触发器左对齐还是右对齐 */
  align?: 'start' | 'end';
  /** 与触发器的间距 */
  gap?: number;
  /** 距离视口边缘的最小留白 */
  margin?: number;
  /** 面板最小宽度跟随触发器 */
  matchWidth?: boolean;
}

interface Tracked {
  trigger: HTMLElement;
  panel: HTMLElement;
  options: PositionOptions;
}

const tracked = new Set<Tracked>();
let listening = false;

export function positionPanel(
  trigger: HTMLElement,
  panel: HTMLElement,
  options: PositionOptions = {},
): void {
  const { align = 'start', gap = 4, margin = 8, matchWidth = true } = options;

  const rect = trigger.getBoundingClientRect();

  // 上次打开可能写下过 minWidth（matchWidth），先清掉再量，
  // 否则换到更窄的触发器时面板仍按旧宽度撑开。
  panel.style.removeProperty('min-width');

  // 面板此刻已是 display:block（只是透明），可以直接量
  const box = panel.getBoundingClientRect();
  let panelW = box.width || panel.offsetWidth;
  const panelH = box.height || panel.offsetHeight;

  const viewportW = document.documentElement.clientWidth;
  const viewportH = document.documentElement.clientHeight;

  // 触发器本身可能比视口还宽（窄屏下的长表单），
  // 最小宽度要跟着夹住，否则内联 min-width 会盖过 max-width 把面板撑出屏幕。
  if (matchWidth && panelW < rect.width) {
    const limit = viewportW - margin * 2;
    panel.style.minWidth = `${Math.round(Math.min(rect.width, limit))}px`;
    panelW = Math.min(rect.width, limit);
  }

  let top = rect.bottom + gap;
  if (top + panelH > viewportH - margin) {
    const above = rect.top - gap - panelH;
    top = above >= margin ? above : Math.max(margin, viewportH - margin - panelH);
  }

  let left = align === 'start' ? rect.left : rect.right - panelW;
  if (left + panelW > viewportW - margin) left = viewportW - margin - panelW;
  if (left < margin) left = margin;

  panel.style.top = `${Math.round(top)}px`;
  panel.style.left = `${Math.round(left)}px`;
  panel.dataset.positioned = 'true';
}

function repositionAll(): void {
  tracked.forEach(({ trigger, panel, options }) => {
    if (panel.dataset.open === 'true' && panel.isConnected) {
      positionPanel(trigger, panel, options);
    }
  });
}

/** 登记一个面板：滚动 / 缩放时自动跟随 */
export function trackPanel(
  trigger: HTMLElement,
  panel: HTMLElement,
  options: PositionOptions = {},
): void {
  tracked.add({ trigger, panel, options });

  if (listening) return;
  listening = true;
  // 捕获阶段才能收到内部滚动容器的事件
  window.addEventListener('scroll', repositionAll, { passive: true, capture: true });
  window.addEventListener('resize', repositionAll, { passive: true });
}

export function untrackPanel(panel: HTMLElement): void {
  tracked.forEach((item) => {
    if (item.panel === panel) tracked.delete(item);
  });
}

/** 关闭时清掉内联坐标，避免下次打开先闪一下旧位置 */
export function resetPanel(panel: HTMLElement): void {
  panel.dataset.positioned = 'false';
  panel.style.removeProperty('top');
  panel.style.removeProperty('left');
  panel.style.removeProperty('min-width');
}
