import { readProgress, saveProgress } from '../lib/gallery-progress';
import Viewer from 'viewerjs';

const BATCH = 12;
const VIEWER_CLASS = 'cosfan-gallery-viewer';
// Above drawers and dialogs (1500), below toasts (1700).
const VIEWER_Z_INDEX = 1600;

function setupGallery(root: HTMLElement): void {
  if (root.dataset.ready === 'true') return;

  const grid = root.querySelector<HTMLElement>('[data-gallery-grid]');
  if (!grid) return;

  const images = JSON.parse(root.dataset.images ?? '[]') as string[];
  if (!images.length) return;
  root.dataset.ready = 'true';

  const blurred = new Set<string>(JSON.parse(root.dataset.blurred ?? '[]'));
  const originalIds = JSON.parse(root.dataset.originalIds ?? '[]') as (string | null)[];
  const imageAlt = (index: number) => (root.dataset.imageAlt ?? '').replace('{index}', String(index + 1));
  const openLabel = (index: number) => (root.dataset.openImage ?? '').replace('{index}', String(index + 1));

  const key = root.dataset.progressKey!;
  const articleId = root.dataset.articleId!;
  const resume = root.querySelector<HTMLButtonElement>('[data-resume]');
  let saved = Number(root.dataset.serverPage) || readProgress(key)[articleId];
  let timer: ReturnType<typeof setTimeout>;
  function updateResume(page: number) {
    if (!resume) return;
    resume.hidden = !(page > 1 && page <= images.length);
    saved = page;
    resume.textContent = root.dataset.resumeLabel?.replace('{page}', String(page)) ?? '';
  }
  updateResume(saved);

  let viewer: Viewer | undefined;
  let trigger: HTMLButtonElement | undefined;
  let count: HTMLElement | undefined;
  let currentIndex = 0;
  let currentImage: HTMLImageElement | undefined;
  let pending: AbortController | undefined;
  const original = document.createElement('button');
  original.type = 'button';
  original.className = 'gallery-viewer-original';
  original.hidden = true;

  function resetOriginal(): void {
    pending?.abort();
    pending = undefined;
    currentImage = undefined;
    original.hidden = true;
    original.disabled = false;
    original.textContent = root.dataset.showOriginal ?? '';
  }

  original.addEventListener('click', async () => {
    const image = currentImage;
    const imageId = originalIds[currentIndex];
    if (!image || !imageId || pending) return;
    const request = new AbortController();
    pending = request;
    original.disabled = true;
    original.textContent = root.dataset.originalLoading ?? '';
    try {
      const response = await fetch('/api/article/original', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ articleId: root.dataset.articleId, imageId }),
        signal: request.signal,
      });
      if (!response.ok) throw new Error('Original unavailable');
      const { url } = await response.json();
      if (request.signal.aborted) return;
      const preview = new Image();
      preview.src = url;
      await preview.decode();
      if (request.signal.aborted || !image.isConnected) return;

      // Only the active canvas changes. Viewer.js keeps the protected slide sources.
      image.addEventListener('load', () => {
        if (image === currentImage) window.dispatchEvent(new Event('resize'));
      }, { once: true });
      image.src = preview.src;
      original.hidden = true;
    } catch {
      if (request.signal.aborted) return;
      original.textContent = root.dataset.originalError ?? '';
      original.disabled = false;
    } finally {
      if (pending === request) pending = undefined;
    }
  });

  function tapViewerControl(event: TouchEvent): void {
    if (event.touches.length || !(event.target instanceof HTMLElement)) return;
    const control = event.target.closest<HTMLElement>('.viewer-button, .viewer-prev, .viewer-next, .gallery-viewer-original');
    const touch = event.changedTouches[0];
    if (!control || !touch) return;
    const endTarget = document.elementFromPoint(touch.clientX, touch.clientY);
    if (!control.contains(endTarget)) return;

    // A swipe can suppress the browser's next synthetic click.
    event.preventDefault();
    control.click();
  }

  function createViewer(): Viewer {
    // Include the entire album without requesting any new images until the viewer opens.
    const source = document.createElement('div');
    source.hidden = true;
    for (const [index, url] of images.entries()) {
      const image = document.createElement('img');
      image.dataset.src = url;
      image.alt = imageAlt(index);
      source.appendChild(image);
    }
    root.appendChild(source);

    return new Viewer(source, {
      url: 'data-src',
      className: VIEWER_CLASS,
      backdrop: 'static',
      button: true,
      title: false,
      toolbar: false,
      navbar: false,
      tooltip: false,
      magnifier: false,
      navigation: images.length > 1,
      slideOnTouch: true,
      zoomOnTouch: true,
      rotateOnTouch: false,
      rotatable: false,
      scalable: false,
      zoomRatio: 0.2,
      minZoomRatio: 0.15,
      maxZoomRatio: 6,
      transition: window.matchMedia('(prefers-reduced-motion: reduce)').matches
        ? false
        : { show: true, hide: false, view: false, zoom: true },
      zIndex: VIEWER_Z_INDEX,
      show() {
        document.documentElement.dataset.scrollLocked = 'true';
      },
      shown() {
        const dialog = document.querySelector<HTMLElement>(`.${VIEWER_CLASS}[aria-modal="true"]`);
        if (!dialog) return;
        dialog.removeAttribute('aria-labelledby');
        dialog.setAttribute('aria-label', root.dataset.preview ?? '');
        dialog.querySelector('.viewer-button')?.setAttribute('aria-label', root.dataset.close ?? '');
        dialog.querySelector('.viewer-prev')?.setAttribute('aria-label', root.dataset.previous ?? '');
        dialog.querySelector('.viewer-next')?.setAttribute('aria-label', root.dataset.next ?? '');
        dialog.addEventListener('touchend', tapViewerControl, { passive: false });

        if (!original.parentElement) {
          const footer = document.createElement('div');
          footer.className = 'gallery-viewer-footer';
          if (images.length > 1) {
            count = document.createElement('span');
            count.className = 'gallery-viewer-count';
            count.setAttribute('role', 'status');
            footer.appendChild(count);
          }
          footer.appendChild(original);
          dialog.appendChild(footer);
        }
        if (count) count.textContent = `${currentIndex + 1} / ${images.length}`;
      },
      view(event) {
        resetOriginal();
        currentIndex = event.detail.index;
        currentImage = event.detail.image;
        original.hidden = !originalIds[currentIndex];
        if (count) count.textContent = `${currentIndex + 1} / ${images.length}`;
      },
      viewed(event) {
        const page = event.detail.index + 1;
        saveProgress(key, articleId, page);
        clearTimeout(timer);
        if(!key.endsWith(':guest')) timer=setTimeout(()=>void fetch('/api/community',{method:'POST',body:new URLSearchParams({action:'progress',id:articleId,page:String(page)}),keepalive:true}).catch(()=>{}),2100);
        updateResume(page);
      },
      hidden() {
        resetOriginal();
        const stillBusy = document.querySelector(
          `[data-sheet][data-open="true"], dialog[data-dialog][open], .${VIEWER_CLASS}[aria-modal="true"]`,
        );
        if (!stillBusy) {
          delete document.documentElement.dataset.scrollLocked;
          trigger?.focus({ preventScroll: true });
        }
        trigger = undefined;
      },
    });
  }

  function openPhoto(button: HTMLButtonElement, index: number) {
    if (!Number.isInteger(index) || index < 0 || index >= images.length) return;
    trigger = button;
    currentIndex = index;
    viewer ??= createViewer();
    viewer.view(currentIndex);
  }
  grid.addEventListener('click', (event) => {
    if (!(event.target instanceof Element)) return;
    const button = event.target.closest<HTMLButtonElement>('[data-gallery-index]');
    if (button) openPhoto(button, Number(button.dataset.galleryIndex));
  });

  resume?.addEventListener('click', () => openPhoto(resume, saved - 1));
  if (location.hash === '#resume' && resume && !resume.hidden) {
    resume.click();
    history.replaceState(history.state, '', location.pathname + location.search);
  }

  const moreButton = root.querySelector<HTMLElement>('[data-gallery-more]');
  moreButton?.addEventListener('click', () => {
    const shown = grid.querySelectorAll('[data-gallery-figure]').length;
    const next = images.slice(shown, shown + BATCH);

    for (const [offset, src] of next.entries()) {
      const index = shown + offset;
      const figure = document.createElement('figure');
      figure.dataset.galleryFigure = '';

      const button = document.createElement('button');
      button.type = 'button';
      button.dataset.galleryIndex = String(index);
      button.setAttribute('aria-label', openLabel(index));

      const image = document.createElement('img');
      image.src = src;
      image.alt = imageAlt(index);
      image.loading = 'lazy';
      image.decoding = 'async';
      button.appendChild(image);
      figure.appendChild(button);

      if (blurred.has(src)) {
        const badge = document.createElement('span');
        badge.dataset.galleryBlurred = '';
        badge.textContent = root.dataset.blurredLabel ?? '';
        figure.appendChild(badge);
      }

      grid.appendChild(figure);
    }

    if (shown + next.length >= images.length) moreButton.remove();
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
