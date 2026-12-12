/**
 * 原生图片裁剪（头像 / 封面）。
 * 零第三方依赖：Canvas 2D + Pointer Events，支持拖拽平移、滚轮 / 双指缩放、90° 旋转。
 *
 * 用法：
 *   <dialog data-image-crop>
 *     <div data-crop-dropzone>…</div>
 *     <canvas data-crop-canvas></canvas>
 *     <input data-crop-input type="file" />
 *     <button data-crop-confirm>确认</button>
 *   </dialog>
 *
 * 确认后向对话框派发 `crop:confirm` 事件，detail = { file, dataUrl }。
 */

export interface CropConfirmDetail {
  file: File;
  dataUrl: string;
}

interface CropState {
  image: HTMLImageElement | null;
  zoom: number;
  rotation: number;
  offsetX: number;
  offsetY: number;
  dragging: boolean;
  pointerX: number;
  pointerY: number;
  pinchDistance: number;
}

/** 画布逻辑尺寸（与实际导出的 200px 解耦，仅作编辑态显示） */
const STAGE_SIZE = 240;
const OUTPUT_SIZE = 200;
const MIN_ZOOM = 1;
const MAX_ZOOM = 3;

export function initImageCrop(root: ParentNode = document): void {
  root.querySelectorAll<HTMLElement>('[data-image-crop]').forEach(setup);
}

function setup(dialog: HTMLElement): void {
  const canvasEl = dialog.querySelector<HTMLCanvasElement>('[data-crop-canvas]');
  const stage = dialog.querySelector<HTMLElement>('[data-crop-stage]');
  const dropzone = dialog.querySelector<HTMLElement>('[data-crop-dropzone]');
  const inputEl = dialog.querySelector<HTMLInputElement>('[data-crop-input]');
  const zoomRange = dialog.querySelector<HTMLInputElement>('[data-crop-zoom]');
  const confirmButton = dialog.querySelector<HTMLButtonElement>('[data-crop-confirm]');
  if (!canvasEl || !inputEl) return;

  const context = canvasEl.getContext('2d');
  if (!context) return;

  // 提升为非空常量，避免函数声明内被 TS 判空（函数声明会被提升，不收窄）
  const canvas: HTMLCanvasElement = canvasEl;
  const input: HTMLInputElement = inputEl;
  const ctx: CanvasRenderingContext2D = context;

  const ratio = Math.min(window.devicePixelRatio || 1, 2);
  canvas.width = STAGE_SIZE * ratio;
  canvas.height = STAGE_SIZE * ratio;
  canvas.style.width = `${STAGE_SIZE}px`;
  canvas.style.height = `${STAGE_SIZE}px`;

  const state: CropState = {
    image: null,
    zoom: 1,
    rotation: 0,
    offsetX: 0,
    offsetY: 0,
    dragging: false,
    pointerX: 0,
    pointerY: 0,
    pinchDistance: 0,
  };

  /**
   * 在给定上下文里按 STAGE_SIZE 坐标系绘制。
   * overlay=true 为编辑态（圆形裁剪蒙层），false 为导出态（方形原图）。
   */
  function paint(target: CanvasRenderingContext2D, size: number, overlay = true): void {
    const scaleFactor = size / STAGE_SIZE;
    target.setTransform(scaleFactor, 0, 0, scaleFactor, 0, 0);

    target.clearRect(0, 0, STAGE_SIZE, STAGE_SIZE);
    if (overlay) {
      target.fillStyle = 'rgba(0, 0, 0, 0.55)';
      target.fillRect(0, 0, STAGE_SIZE, STAGE_SIZE);
    }

    const image = state.image;
    if (!image) return;

    const radius = STAGE_SIZE / 2;
    target.save();
    if (overlay) {
      target.beginPath();
      target.arc(radius, radius, radius, 0, Math.PI * 2);
      target.clip();
    } else {
      target.beginPath();
      target.rect(0, 0, STAGE_SIZE, STAGE_SIZE);
      target.clip();
    }

    const fit = Math.max(STAGE_SIZE / image.width, STAGE_SIZE / image.height);
    const scale = fit * state.zoom;
    target.translate(radius + state.offsetX, radius + state.offsetY);
    target.rotate((state.rotation * Math.PI) / 180);
    target.scale(scale, scale);
    target.drawImage(image, -image.width / 2, -image.height / 2);
    target.restore();

    if (!overlay) return;

    target.beginPath();
    target.arc(radius, radius, radius - 1, 0, Math.PI * 2);
    target.strokeStyle = 'rgba(255, 255, 255, 0.65)';
    target.lineWidth = 2;
    target.stroke();
  }

  function render(): void {
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    paint(ctx, STAGE_SIZE);
  }

  function syncUi(): void {
    dropzone?.classList.toggle('hidden', Boolean(state.image));
    stage?.classList.toggle('hidden', !state.image);
    if (zoomRange) zoomRange.value = String(state.zoom);
    if (confirmButton) confirmButton.disabled = !state.image;
  }

  function reset(): void {
    state.image = null;
    state.zoom = 1;
    state.rotation = 0;
    state.offsetX = 0;
    state.offsetY = 0;
    input.value = '';
    syncUi();
    render();
  }

  function loadFile(file: File): void {
    if (!file.type.startsWith('image/')) {
      window.toast?.(dialog.dataset.cropError ?? '请选择图片文件', 'error');
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      const image = new Image();
      image.onload = () => {
        state.image = image;
        state.zoom = 1;
        state.rotation = 0;
        state.offsetX = 0;
        state.offsetY = 0;
        syncUi();
        render();
      };
      image.src = String(reader.result);
    };
    reader.readAsDataURL(file);
  }

  function clampZoom(value: number): number {
    return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, value));
  }

  input.addEventListener('change', () => {
    const file = input.files?.[0];
    if (file) loadFile(file);
  });

  dropzone?.addEventListener('click', () => input.click());
  for (const type of ['dragenter', 'dragover'] as const) {
    dropzone?.addEventListener(type, (event) => {
      event.preventDefault();
      dropzone.classList.add('border-primary', 'bg-primary/5');
    });
  }
  for (const type of ['dragleave', 'drop'] as const) {
    dropzone?.addEventListener(type, (event) => {
      event.preventDefault();
      dropzone.classList.remove('border-primary', 'bg-primary/5');
    });
  }
  dropzone?.addEventListener('drop', (event) => {
    const file = (event as DragEvent).dataTransfer?.files?.[0];
    if (file) loadFile(file);
  });

  dialog.querySelector('[data-crop-reselect]')?.addEventListener('click', () => input.click());

  // ---- 拖拽平移
  canvas.addEventListener('pointerdown', (event) => {
    if (!state.image) return;
    state.dragging = true;
    state.pointerX = event.clientX;
    state.pointerY = event.clientY;
    canvas.setPointerCapture(event.pointerId);
  });

  canvas.addEventListener('pointermove', (event) => {
    if (!state.dragging) return;
    state.offsetX += event.clientX - state.pointerX;
    state.offsetY += event.clientY - state.pointerY;
    state.pointerX = event.clientX;
    state.pointerY = event.clientY;
    render();
  });

  const stopDrag = (event: PointerEvent): void => {
    if (!state.dragging) return;
    state.dragging = false;
    if (canvas.hasPointerCapture(event.pointerId)) canvas.releasePointerCapture(event.pointerId);
  };
  canvas.addEventListener('pointerup', stopDrag);
  canvas.addEventListener('pointercancel', stopDrag);

  // ---- 滚轮缩放
  canvas.addEventListener(
    'wheel',
    (event) => {
      if (!state.image) return;
      event.preventDefault();
      state.zoom = clampZoom(state.zoom + (event.deltaY > 0 ? -0.08 : 0.08));
      if (zoomRange) zoomRange.value = String(state.zoom);
      render();
    },
    { passive: false },
  );

  // ---- 双指缩放
  canvas.addEventListener(
    'touchmove',
    (event) => {
      if (!state.image || event.touches.length !== 2) return;
      event.preventDefault();
      const [first, second] = [event.touches[0], event.touches[1]];
      const distance = Math.hypot(
        second.clientX - first.clientX,
        second.clientY - first.clientY,
      );
      if (state.pinchDistance > 0) {
        state.zoom = clampZoom(state.zoom + (distance - state.pinchDistance) * 0.006);
        if (zoomRange) zoomRange.value = String(state.zoom);
        render();
      }
      state.pinchDistance = distance;
    },
    { passive: false },
  );

  canvas.addEventListener('touchend', () => {
    state.pinchDistance = 0;
  });

  zoomRange?.addEventListener('input', () => {
    state.zoom = clampZoom(Number(zoomRange.value));
    render();
  });

  dialog.querySelector('[data-crop-rotate-left]')?.addEventListener('click', () => {
    state.rotation -= 90;
    render();
  });
  dialog.querySelector('[data-crop-rotate-right]')?.addEventListener('click', () => {
    state.rotation += 90;
    render();
  });

  confirmButton?.addEventListener('click', () => {
    if (!state.image) {
      window.toast?.(dialog.dataset.cropEmpty ?? '请先选择图片', 'error');
      return;
    }

    const output = document.createElement('canvas');
    output.width = OUTPUT_SIZE;
    output.height = OUTPUT_SIZE;
    const outputContext = output.getContext('2d');
    if (!outputContext) return;
    paint(outputContext, OUTPUT_SIZE, false);

    output.toBlob((blob) => {
      if (!blob) {
        window.toast?.(dialog.dataset.cropFailed ?? '图片处理失败', 'error');
        return;
      }
      const file = new File([blob], 'cropped-image.png', { type: 'image/png' });
      const detail: CropConfirmDetail = { file, dataUrl: output.toDataURL('image/png') };
      dialog.dispatchEvent(
        new CustomEvent<CropConfirmDetail>('crop:confirm', { detail, bubbles: true }),
      );
    }, 'image/png', 0.9);
  });

  const host = dialog instanceof HTMLDialogElement ? dialog : dialog.closest('dialog');
  if (host) {
    host.addEventListener('close', () => {
      // 关闭后重置，避免下次打开残留上一张图
      window.setTimeout(reset, 0);
    });
  }

  reset();
}

declare global {
  interface Window {
    initImageCrop?: typeof initImageCrop;
  }
}
window.initImageCrop = initImageCrop;

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => initImageCrop(), { once: true });
} else {
  initImageCrop();
}
