/**
 * 文章表单（后台新建 / 编辑共用）。
 * 图片与下载资源是动态列表，由脚本维护状态，提交时整体以 JSON 发给 /api/admin/articles。
 */

interface ArticleImageState {
  images: string[];
}

interface DownloadRow {
  id?: number;
  type: string;
  url: string;
  password?: string;
  extractionCode?: string;
}

const DOWNLOAD_TYPES = [
  'baidu',
  '115',
  'quark',
  'aliyun',
  'lanzhuan',
  'lanzou',
  'xunlei',
  'pikpak',
  'onedrive',
  'google',
  'dropbox',
  'mega',
  'telegram',
  'direct',
  'other',
];

function initArticleForm(): void {
  const form = document.querySelector<HTMLFormElement>('[data-article-form]');
  if (!form) return;

  const state: ArticleImageState & { downloads: DownloadRow[] } = {
    images: JSON.parse(form.dataset.images ?? '[]') as string[],
    downloads: JSON.parse(form.dataset.downloads ?? '[]') as DownloadRow[],
  };

  const imagesHost = form.querySelector<HTMLElement>('[data-images]');
  const imagesCount = form.querySelector<HTMLElement>('[data-images-count]');
  const downloadsHost = form.querySelector<HTMLElement>('[data-downloads]');
  const downloadsCount = form.querySelector<HTMLElement>('[data-downloads-count]');
  const workSelect = form.querySelector<HTMLSelectElement>('[name="workId"]');
  const characterSelect = form.querySelector<HTMLSelectElement>('[name="characterId"]');

  // ---------------------------------------------------------------- 图片
  function renderImages(): void {
    if (!imagesHost) return;
    imagesHost.innerHTML = '';

    state.images.forEach((url, index) => {
      const card = document.createElement('div');
      card.className = 'group relative overflow-hidden rounded-lg border bg-muted';
      card.innerHTML = `
        <img src="${url}" alt="" class="aspect-3/4 w-full object-cover" loading="lazy" />
        <div class="absolute inset-x-0 bottom-0 flex items-center justify-center gap-1 bg-black/60 p-1 opacity-0 transition-opacity group-hover:opacity-100">
          <button type="button" data-move="up" class="rounded px-1.5 py-0.5 text-xs text-white hover:bg-white/20">↑</button>
          <button type="button" data-move="down" class="rounded px-1.5 py-0.5 text-xs text-white hover:bg-white/20">↓</button>
          <button type="button" data-remove class="rounded px-1.5 py-0.5 text-xs text-white hover:bg-white/20">✕</button>
        </div>
        <span class="absolute top-1 left-1 rounded bg-black/60 px-1.5 py-0.5 text-[10px] text-white">${index + 1}</span>
      `;

      card.querySelector('[data-remove]')?.addEventListener('click', () => {
        state.images.splice(index, 1);
        renderImages();
      });
      card.querySelector('[data-move="up"]')?.addEventListener('click', () => {
        if (index === 0) return;
        const [item] = state.images.splice(index, 1);
        state.images.splice(index - 1, 0, item);
        renderImages();
      });
      card.querySelector('[data-move="down"]')?.addEventListener('click', () => {
        if (index >= state.images.length - 1) return;
        const [item] = state.images.splice(index, 1);
        state.images.splice(index + 1, 0, item);
        renderImages();
      });

      imagesHost.appendChild(card);
    });

    if (imagesCount) imagesCount.textContent = String(state.images.length);
  }

  async function uploadFiles(files: FileList | File[]): Promise<string[]> {
    const urls: string[] = [];
    for (const file of Array.from(files)) {
      const formData = new FormData();
      formData.append('file', file);
      try {
        const response = await fetch('/api/upload', {
          method: 'POST',
          body: formData,
          headers: { Accept: 'application/json' },
          credentials: 'same-origin',
        });
        const payload = (await response.json().catch(() => null)) as
          | { ok?: boolean; url?: string; message?: string }
          | null;
        if (payload?.ok && payload.url) urls.push(payload.url);
        else window.toast?.(payload?.message ?? form?.dataset.msgUpload ?? '', 'error');
      } catch {
        window.toast?.(form?.dataset.msgUpload ?? '', 'error');
      }
    }
    return urls;
  }

  form.querySelector('[data-add-image-url]')?.addEventListener('click', () => {
    const input = form.querySelector<HTMLInputElement>('[data-image-url]');
    const value = input?.value.trim();
    if (!value) return;
    state.images.push(value);
    if (input) input.value = '';
    renderImages();
  });

  form.querySelector<HTMLInputElement>('[data-image-file]')?.addEventListener('change', async (event) => {
    const input = event.target as HTMLInputElement;
    if (!input.files?.length) return;
    const urls = await uploadFiles(input.files);
    state.images.push(...urls);
    input.value = '';
    renderImages();
  });

  // ---------------------------------------------------------------- 下载资源
  function downloadRow(row: DownloadRow, index: number): HTMLElement {
    const wrapper = document.createElement('div');
    wrapper.className = 'grid grid-cols-1 gap-2 rounded-lg border p-3 sm:grid-cols-12';

    const options = DOWNLOAD_TYPES.map(
      (type) => `<option value="${type}"${type === row.type ? ' selected' : ''}>${type}</option>`,
    ).join('');

    wrapper.innerHTML = `
      <select data-f="type" class="border-input dark:bg-input/30 h-9 rounded-md border bg-transparent px-2 text-sm sm:col-span-2">${options}</select>
      <input data-f="url" value="${row.url ?? ''}" placeholder="https://" class="border-input dark:bg-input/30 h-9 rounded-md border bg-transparent px-2 text-sm sm:col-span-5" />
      <input data-f="password" value="${row.password ?? ''}" placeholder="password" class="border-input dark:bg-input/30 h-9 rounded-md border bg-transparent px-2 text-sm sm:col-span-2" />
      <input data-f="extractionCode" value="${row.extractionCode ?? ''}" placeholder="code" class="border-input dark:bg-input/30 h-9 rounded-md border bg-transparent px-2 text-sm sm:col-span-2" />
      <button type="button" data-remove class="text-destructive text-sm hover:underline sm:col-span-1">✕</button>
    `;

    wrapper.querySelectorAll<HTMLInputElement | HTMLSelectElement>('[data-f]').forEach((input) => {
      input.addEventListener('input', () => {
        const field = input.dataset.f as keyof DownloadRow;
        if (field === 'type') state.downloads[index].type = input.value;
        else if (field === 'url') state.downloads[index].url = input.value;
        else if (field === 'password') state.downloads[index].password = input.value;
        else if (field === 'extractionCode') state.downloads[index].extractionCode = input.value;
      });
    });

    wrapper.querySelector('[data-remove]')?.addEventListener('click', () => {
      state.downloads.splice(index, 1);
      renderDownloads();
    });

    return wrapper;
  }

  function renderDownloads(): void {
    if (!downloadsHost) return;
    downloadsHost.innerHTML = '';
    state.downloads.forEach((row, index) => {
      downloadsHost.appendChild(downloadRow(row, index));
    });
    if (downloadsCount) downloadsCount.textContent = String(state.downloads.length);
  }

  form.querySelector('[data-add-download]')?.addEventListener('click', () => {
    state.downloads.push({ type: 'baidu', url: '', password: '', extractionCode: '' });
    renderDownloads();
  });

  // ---------------------------------------------------------------- 作品 → 角色级联
  async function loadCharacters(workId: string): Promise<void> {
    if (!characterSelect) return;
    characterSelect.innerHTML = '<option value="">-</option>';
    if (!workId) return;

    try {
      const response = await fetch(`/api/admin-options/characters?workId=${encodeURIComponent(workId)}`);
      const payload = (await response.json().catch(() => null)) as
        | { ok?: boolean; data?: Array<{ id: number; name: string }> }
        | null;
      if (!payload?.ok || !payload.data) return;
      for (const item of payload.data) {
        const option = document.createElement('option');
        option.value = String(item.id);
        option.textContent = item.name;
        characterSelect.appendChild(option);
      }
    } catch {
      /* 忽略：级联失败不影响主流程 */
    }
  }

  workSelect?.addEventListener('change', () => {
    void loadCharacters(workSelect.value);
  });

  // ---------------------------------------------------------------- 内联新建 Coser / 作品 / 角色
  const quickDialog = document.getElementById('quick-create-dialog') as HTMLDialogElement | null;
  const quickForm = document.querySelector<HTMLFormElement>('[data-quick-create-form]');
  const quickTitle = quickDialog?.querySelector<HTMLElement>('#quick-create-dialog-title');
  const quickDescription = quickDialog?.querySelector<HTMLElement>(
    '#quick-create-dialog-description',
  );

  const targetSelects: Record<string, HTMLSelectElement | null> = {
    coser: form.querySelector<HTMLSelectElement>('[name="categoryId"]'),
    work: workSelect,
    character: characterSelect,
  };

  function labelOf(target: string): string {
    const labels: Record<string, string | undefined> = {
      coser: quickForm?.dataset.labelCoser,
      work: quickForm?.dataset.labelWork,
      character: quickForm?.dataset.labelCharacter,
    };
    return labels[target] ?? target;
  }

  function addOption(select: HTMLSelectElement | null, id: number, name: string): void {
    if (!select) return;
    const value = String(id);
    const existing = Array.from(select.options).find((option) => option.value === value);
    if (existing) {
      existing.textContent = name;
      select.value = value;
      return;
    }
    const option = document.createElement('option');
    option.value = value;
    option.textContent = name;
    select.appendChild(option);
    select.value = value;
  }

  document.addEventListener('click', (event) => {
    const trigger = (event.target as HTMLElement | null)?.closest<HTMLElement>(
      '[data-quick-create]',
    );
    if (!trigger || !quickForm || !quickDialog) return;

    const target = trigger.dataset.quickCreate ?? '';
    if (!targetSelects[target]) return;

    // 角色必须挂在作品下，先选作品再新建
    if (target === 'character' && !workSelect?.value) {
      window.toast?.(quickForm.dataset.msgNeedWork ?? '', 'error');
      workSelect?.focus();
      return;
    }

    quickForm.reset();
    const targetInput = quickForm.querySelector<HTMLInputElement>('[name="target"]');
    const workInput = quickForm.querySelector<HTMLInputElement>('[name="workId"]');
    if (targetInput) targetInput.value = target;
    if (workInput) workInput.value = target === 'character' ? (workSelect?.value ?? '') : '';

    const label = labelOf(target);
    if (quickTitle) {
      quickTitle.textContent = (quickForm.dataset.titleTemplate ?? '__TARGET__').replace(
        '__TARGET__',
        label,
      );
    }
    if (quickDescription) {
      quickDescription.textContent = '';
      quickDescription.hidden = true;
    }

    event.preventDefault();
    quickDialog.showModal();
    quickForm.querySelector<HTMLInputElement>('[name="name"]')?.focus();
  });

  quickForm?.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!quickForm) return;

    const target = quickForm.querySelector<HTMLInputElement>('[name="target"]')?.value ?? '';
    const name = quickForm.querySelector<HTMLInputElement>('[name="name"]')?.value.trim() ?? '';
    const description =
      quickForm.querySelector<HTMLTextAreaElement>('[name="description"]')?.value.trim() ?? '';
    const workId = quickForm.querySelector<HTMLInputElement>('[name="workId"]')?.value ?? '';

    if (!name) return;

    const submitButton = quickForm.querySelector<HTMLButtonElement>('[type="submit"]');
    if (submitButton) {
      submitButton.disabled = true;
      submitButton.setAttribute('aria-busy', 'true');
    }

    try {
      const response = await fetch(quickForm.dataset.endpoint ?? '/api/admin-quick-create', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({
          target,
          name,
          description,
          workId: workId ? Number(workId) : undefined,
          locale: quickForm.dataset.locale,
        }),
      });
      const payload = (await response.json().catch(() => null)) as
        | { ok?: boolean; message?: string; data?: { id?: number; name?: string } }
        | null;

      if (!response.ok || payload?.ok === false || !payload?.data?.id) {
        window.toast?.(payload?.message ?? '', 'error');
        return;
      }

      const created = payload.data;
      addOption(targetSelects[target] ?? null, created.id as number, created.name ?? name);

      // 新建作品后自动加载其角色列表
      if (target === 'work') void loadCharacters(String(created.id));

      window.toast?.(payload.message ?? '', 'success');
      quickDialog?.close();
    } catch {
      window.toast?.(quickForm.dataset.msgFailed ?? '', 'error');
    } finally {
      if (submitButton) {
        submitButton.disabled = false;
        submitButton.removeAttribute('aria-busy');
      }
    }
  });

  // ---------------------------------------------------------------- 提交
  form.addEventListener('submit', async (event) => {
    event.preventDefault();

    const readValue = (name: string): string =>
      form.querySelector<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>(
        `[name="${name}"]`,
      )?.value ?? '';

    const readChecked = (name: string): boolean =>
      Boolean(form.querySelector<HTMLInputElement>(`[name="${name}"]`)?.checked);

    const title = readValue('title').trim();
    const categoryId = readValue('categoryId');

    if (!title) {
      window.toast?.(form.dataset.msgTitle ?? '', 'error');
      return;
    }
    if (!categoryId) {
      window.toast?.(form.dataset.msgCategory ?? '', 'error');
      return;
    }

    const payload: Record<string, unknown> = {
      _action: form.dataset.mode === 'edit' ? 'update' : 'create',
      id: form.dataset.id || undefined,
      locale: form.dataset.locale,
      title,
      summary: readValue('summary'),
      content: readValue('content'),
      categoryId: Number(categoryId),
      workId: readValue('workId') ? Number(readValue('workId')) : undefined,
      characterId: readValue('characterId') ? Number(readValue('characterId')) : undefined,
      cover: readValue('cover'),
      status: readValue('status') || 'DRAFT',
      type: readValue('type') || 'mixed',
      sort: 0,
      viewPrice: Number(readValue('viewPrice')) || 0,
      requireLogin: readChecked('requireLogin'),
      requireFollow: readChecked('requireFollow'),
      requirePayment: readChecked('requirePayment'),
      requireMembership: readChecked('requireMembership'),
      listRequireLogin: readChecked('listRequireLogin'),
      isNsfw: readChecked('isNsfw'),
      images: state.images,
      downloads: state.downloads,
    };

    const submitButton = form.querySelector<HTMLButtonElement>('[type="submit"]');
    if (submitButton) submitButton.disabled = true;

    try {
      const response = await fetch('/api/admin/articles', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify(payload),
      });
      const result = (await response.json().catch(() => null)) as
        | { ok?: boolean; message?: string; redirect?: string }
        | null;

      if (!response.ok || result?.ok === false) {
        window.toast?.(result?.message ?? form.dataset.msgFailed ?? '', 'error');
        return;
      }

      window.toast?.(result?.message ?? '', 'success');
      window.location.href = result?.redirect ?? '/dashboard/articles';
    } catch {
      window.toast?.(form.dataset.msgFailed ?? '', 'error');
    } finally {
      if (submitButton) submitButton.disabled = false;
    }
  });

  renderImages();
  renderDownloads();
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => initArticleForm(), { once: true });
} else {
  initArticleForm();
}

export { initArticleForm };
