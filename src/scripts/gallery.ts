/**
 * 图集交互：缩略图网格 + Viewer.js 全屏查看器。
 *
 * 为什么用 Viewer.js：原生 <dialog> 手写的灯箱没有缩放锚点、双指手势、
 * 旋转翻转和焦点陷阱，长图/竖图在大屏上体验很差。Viewer.js 自带
 * 手势、滚轮缩放、键盘、工具栏与无障碍处理，这里只负责「首屏 12 张 +
 * 加载更多」以及把它挂到网格上。
 */
import Viewer from 'viewerjs';

/** 每次「加载更多」追加的数量 */
const BATCH = 12;

/** Viewer 浮层 z-index：要盖住 Dialog(1500) / Sheet(1500)，但低于 Toast(1700) */
const VIEWER_Z_INDEX = 1600;

const FIGURE_CLASS =
  'bg-muted group relative aspect-3/4 cursor-zoom-in overflow-hidden rounded-lg';

function createFigure(src: string, alt: string): HTMLElement {
  const figure = document.createElement('figure');
  figure.className = FIGURE_CLASS;
  figure.dataset.galleryFigure = '';

  const img = document.createElement('img');
  img.src = src;
  img.alt = alt;
  img.loading = 'lazy';
  img.decoding = 'async';
  img.className = 'h-full w-full object-cover';
  img.sizes = '(max-width: 640px) 33vw, (max-width: 1024px) 25vw, 16vw';

  figure.appendChild(img);
  return figure;
}

function setupGallery(root: HTMLElement): void {
  if (root.dataset.ready === 'true') return;

  const grid = root.querySelector<HTMLElement>('[data-gallery-grid]');
  if (!grid) return;
  root.dataset.ready = 'true';

  let images: string[] = [];
  try {
    images = JSON.parse(root.dataset.images ?? '[]') as string[];
  } catch {
    images = [];
  }
  if (!images.length) return;

  const altOf = (index: number) =>
    root.querySelector<HTMLImageElement>('[data-gallery-grid] img')?.alt ??
    `image ${index + 1}`;

  const viewer = new Viewer(grid, {
    // 非 inline：全屏浮层，随视口自适应
    inline: false,
    button: true,
    navbar: false,
    title: (image: HTMLImageElement) => {
      const w = image.naturalWidth;
      const h = image.naturalHeight;
      return w && h ? `${w} × ${h}` : '';
    },
    toolbar: {
      zoomIn: 1,
      zoomOut: 1,
      oneToOne: 1,
      reset: 1,
      prev: 1,
      play: 0,
      next: 1,
      rotateLeft: 1,
      rotateRight: 1,
      flipHorizontal: 0,
      flipVertical: 0,
    },
    zoomRatio: 0.2,
    minZoomRatio: 0.15,
    maxZoomRatio: 6,
    movable: true,
    keyboard: true,
    transition: true,
    loading: true,
    backdrop: true,
    loop: true,
    zIndex: VIEWER_Z_INDEX,
    zIndexInline: VIEWER_Z_INDEX,
  });

  const moreButton = root.querySelector<HTMLElement>('[data-gallery-more]');

  // Viewer 自带浮层但不锁滚动，这里复用全局的 html[data-scroll-locked] 规则
  // Viewer 自带浮层但不锁滚动；锁定时同时把 scrollbar-gutter 收掉（globals.css 里定义），
  // 否则右侧会空出一条滚动条槽位的白边。
  const lockScroll = (locked: boolean) => {
    const root = document.documentElement;
    if (locked) {
      root.dataset.scrollLocked = 'true';
      return;
    }
    // 还有抽屉 / 弹窗开着时不要解锁
    const stillBusy =
      document.querySelector('[data-sheet][data-open="true"]') !== null ||
      document.querySelector('dialog[data-dialog][open]') !== null;
    if (!stillBusy) delete root.dataset.scrollLocked;
  };
  grid.addEventListener('show', () => lockScroll(true));
  grid.addEventListener('hidden', () => lockScroll(false));

  moreButton?.addEventListener('click', () => {
    const shown = grid.querySelectorAll('img').length;
    const next = images.slice(shown, shown + BATCH);

    for (let i = 0; i < next.length; i += 1) {
      grid.appendChild(createFigure(next[i], altOf(shown + i)));
    }

    // 通知 Viewer 重新扫描图片列表
    viewer.update();

    if (grid.querySelectorAll('img').length >= images.length) {
      moreButton.remove();
    }
  });
}

function initAll(): void {
  document.querySelectorAll<HTMLElement>('[data-gallery]').forEach(setupGallery);
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', initAll, { once: true });
} else {
  initAll();
}

export { setupGallery };
