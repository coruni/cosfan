/**
 * 后台通用表单交互：
 * 1. 行内「编辑 / 详情 / 删除」按钮把 data-row JSON 回填到对应弹窗
 * 2. 图片字段支持本地选择上传（复用 /api/upload）
 */
import { setValue } from './select';

const UPLOAD_URL = '/api/upload';

interface AdminRow {
  id?: number | string;
  [key: string]: unknown;
}

function parseRow(element: HTMLElement): AdminRow {
  try {
    return JSON.parse(element.dataset.row ?? '{}') as AdminRow;
  } catch {
    return {};
  }
}

function setFieldValue(element: HTMLElement, value: unknown): void {
  const name = element.dataset.field ?? '';
  const text = value === undefined || value === null ? '' : String(value);

  // 自定义下拉：值写在隐藏 input 上，必须一并刷新触发器文案
  const select = element.closest<HTMLElement>('[data-select]');
  if (select) {
    setValue(select, text);
    return;
  }

  if (element instanceof HTMLTextAreaElement) {
    element.value = text;
    return;
  }

  if (element instanceof HTMLInputElement) {
    if (element.type === 'datetime-local') {
      const raw = typeof value === 'string' ? value : '';
      element.value = raw ? new Date(raw).toISOString().slice(0, 16) : '';
      return;
    }
    element.value = text;
  }

  // 同步图片预览
  const preview = element.closest('div')?.parentElement?.querySelector<HTMLImageElement>(
    `[data-preview="${name}"]`,
  );
  if (preview) {
    const url = typeof value === 'string' ? value : '';
    preview.src = url;
    preview.hidden = !url;
  }
}

function fillForm(form: HTMLFormElement, row: AdminRow): void {
  form.querySelectorAll<HTMLElement>('[data-field]').forEach((element) => {
    const name = element.dataset.field ?? '';
    setFieldValue(element, row[name]);
  });

  const idInput = form.querySelector<HTMLInputElement>('input[name="id"]');
  if (idInput) idInput.value = row.id === undefined ? '' : String(row.id);
}

/** 详情弹窗：按 data-detail-field 填充文本 */
function fillDetail(dialog: HTMLElement, row: AdminRow): void {
  dialog.querySelectorAll<HTMLElement>('[data-detail-value]').forEach((element) => {
    const key = element.dataset.detailValue ?? '';
    const value = key.split('.').reduce<unknown>((acc, part) => {
      if (acc && typeof acc === 'object' && part in (acc as Record<string, unknown>)) {
        return (acc as Record<string, unknown>)[part];
      }
      return undefined;
    }, row);

    if (value === undefined || value === null || value === '') {
      element.textContent = '-';
    } else if (Array.isArray(value)) {
      element.textContent = String(value.length);
    } else if (typeof value === 'object') {
      const record = value as Record<string, unknown>;
      element.textContent = String(record.title ?? record.name ?? record.username ?? '-');
    } else {
      element.textContent = String(value);
    }
  });
}

function initRows(root: ParentNode = document): void {
  root.querySelectorAll<HTMLElement>('[data-admin-edit]').forEach((button) => {
    button.addEventListener('click', () => {
      const dialogId = button.dataset.adminEdit ?? '';
      const dialog = document.getElementById(dialogId);
      const form = dialog?.querySelector('form');
      if (!dialog || !form) return;
      fillForm(form as HTMLFormElement, parseRow(button));
      (dialog as HTMLDialogElement).showModal();
    });
  });

  root.querySelectorAll<HTMLElement>('[data-admin-detail]').forEach((button) => {
    button.addEventListener('click', () => {
      const dialogId = button.dataset.adminDetail ?? '';
      const dialog = document.getElementById(dialogId);
      if (!dialog) return;
      fillDetail(dialog, parseRow(button));
      (dialog as HTMLDialogElement).showModal();
    });
  });

  root.querySelectorAll<HTMLElement>('[data-admin-delete]').forEach((button) => {
    button.addEventListener('click', () => {
      const dialogId = button.dataset.adminDelete ?? '';
      const dialog = document.getElementById(dialogId);
      const form = dialog?.querySelector('form');
      if (!dialog || !form) return;

      const row = parseRow(button);
      const idInput = form.querySelector<HTMLInputElement>('input[name="id"]');
      if (idInput) idInput.value = row.id === undefined ? '' : String(row.id);

      const textHost = dialog.querySelector<HTMLElement>('[data-delete-text]');
      const template = (form as HTMLFormElement).dataset.deleteTemplate ?? '';
      if (textHost) {
        const name =
          (row.title as string) ||
          (row.name as string) ||
          (row.username as string) ||
          (row.content as string) ||
          String(row.id ?? '');
        textHost.textContent = template.replace('__NAME__', name);
      }

      (dialog as HTMLDialogElement).showModal();
    });
  });

  // 图片上传
  root.querySelectorAll<HTMLElement>('[data-upload-for]').forEach((button) => {
    const input = document.getElementById(button.dataset.uploadFor ?? '');
    if (!input) return;

    button.addEventListener('click', () => {
      const picker = document.createElement('input');
      picker.type = 'file';
      picker.accept = 'image/*';
      picker.addEventListener('change', async () => {
        const file = picker.files?.[0];
        if (!file) return;

        const formData = new FormData();
        formData.append('file', file);

        const original = button.textContent;
        button.setAttribute('disabled', 'true');
        button.textContent = '...';

        try {
          const response = await fetch(UPLOAD_URL, {
            method: 'POST',
            body: formData,
            headers: { Accept: 'application/json' },
            credentials: 'same-origin',
          });
          const payload = (await response.json().catch(() => null)) as
            | { ok?: boolean; url?: string; message?: string }
            | null;

          if (!payload?.ok || !payload.url) {
            window.toast?.(payload?.message ?? '', 'error');
            return;
          }

          (input as HTMLInputElement).value = payload.url;
          const preview = document.querySelector<HTMLImageElement>(
            `[data-preview="${(input as HTMLInputElement).dataset.field ?? ''}"]`,
          );
          if (preview) {
            preview.src = payload.url;
            preview.hidden = false;
          }
        } catch {
          window.toast?.('', 'error');
        } finally {
          button.removeAttribute('disabled');
          button.textContent = original;
        }
      });
      picker.click();
    });
  });
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => initRows(), { once: true });
} else {
  initRows();
}

export { initRows };
