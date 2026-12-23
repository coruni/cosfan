import { mergeAliases } from '../lib/aliases';
/**
 * 后台通用表单交互：
 * 1. 行内「编辑 / 详情 / 删除」按钮把 data-row JSON 回填到对应弹窗
 * 2. 图片字段支持本地选择上传（复用 /api/upload）
 */
import { setValue } from './select';
import { pickFiles, uploadFiles } from './upload';
import { progressLabel } from './upload-progress';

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

/**
 * 「自动获取资料」：按名称去 Bangumi 百科（动画/游戏/书籍/三次元）/ AniList / 微博 / X 查资料并回填表单。
 *
 * 与新建文章页的快捷新建弹窗同一套后端（/api/admin-options/enrich），
 * 但这里要兼容通用 CRUD 弹窗的两套表单（create-* / edit-*），
 * 所以作用域限定在按钮所在的 form 内。
 */
function initEnrich(form: HTMLFormElement, button: HTMLElement): void {
  const target = form.dataset.enrichTarget ?? '';
  if (!target) return;

  const nameKey = form.dataset.nameKey ?? 'name';
  const needNameMessage = form.dataset.msgEnrichNeedName ?? '';

  const readField = (name: string): string =>
    form.querySelector<HTMLInputElement | HTMLTextAreaElement>(`[data-field="${name}"]`)?.value.trim() ??
    '';

  /** 回填单个字段；图片字段额外同步预览图 */
  const fill = (name: string, value: unknown): void => {
    const text = typeof value === 'string' ? value.trim() : '';
    if (!text) return;

    const element = form.querySelector<HTMLElement>(`[data-field="${name}"]`);
    if (!element) return;

    setFieldValue(element, text);

    if (element instanceof HTMLInputElement && element.dataset.field) {
      const preview = form.querySelector<HTMLImageElement>(
        `[data-preview="${element.dataset.field}"]`,
      );
      if (preview) {
        preview.src = text;
        preview.hidden = false;
      }
    }
  };

  button.addEventListener('click', async () => {
    const name = readField(nameKey);
    if (!name) {
      window.toast?.(needNameMessage, 'error');
      form.querySelector<HTMLElement>(`[data-field="${nameKey}"]`)?.focus();
      return;
    }

    const original = button.innerHTML;
    button.setAttribute('disabled', 'true');
    button.setAttribute('aria-busy', 'true');
    // 查资料要打外部 API，可能几秒；按钮上给出明确反馈
    button.textContent = form.dataset.msgEnrichLoading ?? '...';

    try {
      const params = new URLSearchParams({ target, name });
      // 角色需要作品：后端会拿 workId 翻成作品名再去 Bangumi 百科（含游戏）/ AniList 查
      if (target === 'character') {
        const workId = readField('workId');
        if (!workId) {
          window.toast?.(form.dataset.msgEnrichNeedWork ?? '', 'error');
          return;
        }
        params.set('workId', workId);
      }

      const response = await fetch(`/api/admin-options/enrich?${params.toString()}`, {
        credentials: 'same-origin',
        headers: { Accept: 'application/json' },
      });
      const payload = (await response.json().catch(() => null)) as
        | {
            ok?: boolean;
            message?: string;
            data?: {
              name?: string;
              aliases?: string[];
              description?: string;
              avatar?: string;
              background?: string;
              cover?: string;
            };
          }
        | null;

      if (!response.ok || payload?.ok === false || !payload?.data) {
        window.toast?.(payload?.message ?? form.dataset.msgEnrichFailed ?? '', 'error');
        return;
      }

      const data = payload.data;
      // 简介 / 三张图都按同名字段回填；名称不回填（用户输入的名字是权威值，
      // 自动抓到的译名可能和站点里已有的写法不一致）
      if (data.aliases) fill('aliases', mergeAliases(name, readField('aliases'), data.aliases));
      fill('description', data.description);
      if (target !== 'character' || !readField('avatar')) fill('avatar', data.avatar);
      if (target !== 'character' || !readField('background')) {
        fill('background', data.background || (target === 'character' ? readField('avatar') : ''));
      }
      fill('cover', data.cover);

      if (target === 'character' && !data.avatar && !data.background) {
        window.toast?.(document.documentElement.lang.startsWith('en')
          ? 'Profile found, but no character images were available.'
          : '已获取角色资料，来源未提供可用的角色图片。', 'error');
        return;
      }
      window.toast?.(form.dataset.msgEnrichSuccess ?? '', 'success');
    } catch {
      window.toast?.(form.dataset.msgEnrichFailed ?? '', 'error');
    } finally {
      button.removeAttribute('disabled');
      button.removeAttribute('aria-busy');
      button.innerHTML = original;
    }
  });
}

function initRows(root: ParentNode = document): void {
  const batchButtons = root.querySelectorAll<HTMLButtonElement>('[data-fill-aliases], [data-fill-character-images]');
  const status = root.querySelector<HTMLElement>('[data-alias-status]');
  for (const button of batchButtons) {
    if (!status) continue;
    const images = button.hasAttribute('data-fill-character-images');
    const zh = button.dataset.locale === 'zh';
    const label = button.textContent;
    let running = false;
    button.addEventListener('click', async () => {
      if (running) {
        running = false;
        button.disabled = true;
        return;
      }
      running = true;
      batchButtons.forEach(other => { other.disabled = other !== button; });
      button.textContent = zh ? '停止补充' : 'Stop';
      status.textContent = zh ? '正在查询…' : 'Looking up…';
      let after = '0', total = 0, updated = 0, failed = 0;
      try {
        while (running) {
          const response = await fetch(images ? '/api/admin-options/character-images' : '/api/admin-options/aliases', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ target: button.dataset.fillAliases, after }),
          });
          const result = await response.json();
          if (!response.ok || !result.ok) throw new Error('Lookup failed');
          if (result.done) break;
          after = result.next;
          total++;
          if (result.updated) updated++;
          if (result.failed) failed++;
          status.textContent = zh ? `已检查 ${total}，补充 ${updated}，失败 ${failed}`
            : `Checked ${total}, updated ${updated}, failed ${failed}`;
          await new Promise(resolve => setTimeout(resolve, 1000));
        }
        if (!total) status.textContent = zh ? '暂无记录' : 'No entries';
        if (updated) window.location.reload();
      } catch {
        status.textContent = zh ? '补充中断，已写入的资料已保留' : 'Stopped. Saved changes were kept.';
      } finally {
        running = false;
        batchButtons.forEach(other => { other.disabled = false; });
        button.textContent = label;
      }
    });
  }
  const fill = root.querySelector<HTMLButtonElement>('[data-fill-coser-images]');
  fill?.addEventListener('click', async () => {
    const zh = fill.dataset.locale === 'zh';
    const label = fill.textContent;
    fill.disabled = true;
    fill.textContent = zh ? '正在补图…' : 'Filling images…';
    try {
      const response = await fetch('/api/admin/categories', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ _action: 'fillImages', locale: fill.dataset.locale }),
      });
      const result = await response.json();
      if (!response.ok || !result.ok) throw new Error('Failed to fill images');
      if (result.count) {
        window.toast?.(zh ? `已为 ${result.count} 位 Coser 补图` : `Updated ${result.count} Cosers`, 'success');
        window.setTimeout(() => window.location.reload(), 1200);
        return;
      }
      window.toast?.(zh ? '没有可用于补图的图片' : 'No eligible images found for missing avatars or covers.', 'success');
    } catch {
      window.toast?.(zh ? '补图失败，请重试' : 'Failed to fill images. Please retry.', 'error');
    }
    fill.disabled = false;
    fill.textContent = label;
  });

  // 自动获取资料：按钮在各自表单内，按 form 逐个绑定
  root.querySelectorAll<HTMLElement>('[data-enrich]').forEach((button) => {
    const form = button.closest('form');
    if (form) initEnrich(form, button);
  });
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
    const inputId = button.dataset.uploadFor ?? '';
    const input = document.getElementById(inputId) as HTMLInputElement | null;
    if (!input) return;

    button.addEventListener('click', async () => {
      const files = await pickFiles('image/*', false);
      if (files.length === 0) return;

      // 进度直接写在按钮上（上传中 45% → 处理中…），并锁住防重复点击
      const original = button.innerHTML;
      button.setAttribute('disabled', 'true');
      button.setAttribute('aria-busy', 'true');

      try {
        const result = await uploadFiles(
          files,
          (message) => window.toast?.(message || button.dataset.msgUpload || '', 'error'),
          {
            onProgress: (_file, _index, _total, state) => {
              button.textContent = progressLabel(state);
            },
          },
        );
        const url = result.urls[0];
        if (!url) return;

        input.value = url;

        // 预览图要在同一个表单 / 弹窗范围内找：
        // 页面里同时存在 create-* 与 edit-* 两套 data-preview，用全局选择器会串台
        const scope = input.closest('form') ?? document;
        const name = input.dataset.field ?? input.name;
        const preview = scope.querySelector<HTMLImageElement>(`[data-preview="${name}"]`);
        if (preview) {
          preview.src = url;
          preview.hidden = false;
        }
      } finally {
        button.removeAttribute('disabled');
        button.removeAttribute('aria-busy');
        button.innerHTML = original;
      }
    });
  });
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => initRows(), { once: true });
} else {
  initRows();
}

export { initRows };
