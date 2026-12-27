import { mergeAliases } from '../lib/aliases';
/**
 * 文章表单（后台新建 / 编辑共用）。
 * 图片与下载资源是动态列表，由脚本维护状态，提交时整体以 JSON 发给 /api/admin/articles。
 */
import { parseNetdiskShare } from '@/lib/netdisk';
import { normalizeNewArticleTitle, type TitleOption } from '@/lib/article-title';
import { thumbUrl } from '@/lib/media/thumb-url';
import {
  closeAll,
  createSelect,
  focusSelect,
  getValue,
  initSelects,
  setOptions,
  setValue,
  upsertOption,
} from './select';
import { pickFiles, uploadFiles } from './upload';
import { captureGalleryDrop, galleryUploadBatches, orderGalleryFiles, type GalleryFile } from './gallery-files';
import { createCardPlaceholder, progressLabel, type CardPlaceholder } from './upload-progress';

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
  const imagesEmpty = form.querySelector<HTMLElement>('[data-images-empty]');
  const coverInput = form.querySelector<HTMLInputElement>('#cover');
  const coverPreview = form.querySelector<HTMLImageElement>('[data-preview="cover"]');
  const creating = form.dataset.mode === 'create';
  let nsfwChanged = false;
  form.querySelector<HTMLInputElement>('[name="isNsfw"]')?.addEventListener('change', () => {
    nsfwChanged = true;
  });
  let autoCover = creating && !coverInput?.value.trim();

  // 自动封面跟随图集排序。清空自定义封面后，在离开输入框时恢复首图。
  function syncCover(): void {
    if (!coverInput || !coverPreview) return;
    if (autoCover) coverInput.value = state.images[0] ?? '';
    const url = coverInput.value.trim();
    coverPreview.hidden = !url;
    if (url) coverPreview.src = thumbUrl(url, 240);
    else coverPreview.removeAttribute('src');
  }
  coverInput?.addEventListener('input', () => {
    autoCover = creating && !coverInput.value.trim();
  });
  coverInput?.addEventListener('change', syncCover);

  const downloadsHost = form.querySelector<HTMLElement>('[data-downloads]');
  const downloadsCount = form.querySelector<HTMLElement>('[data-downloads-count]');

  /** 按 name 找到自定义下拉的根节点（隐藏 input 被包在 [data-select] 里） */
  const selectOf = (name: string): HTMLElement | null =>
    form
      .querySelector<HTMLElement>(`[name="${name}"]`)
      ?.closest<HTMLElement>('[data-select]') ?? null;

  const coserSelect = selectOf('coserId');
  const workSelect = selectOf('workId');
  const characterSelect = selectOf('characterId');

  // ---------------------------------------------------------------- 图片
  /**
   * 正在上传的占位卡。
   * renderImages() 用 innerHTML 整块重建网格，会把占位卡一并清掉；
   * 上传期间用户如果删掉某张已存在的图就会触发重建 —— 重建后把占位卡补回去，
   * 进度条不会凭空消失。
   */
  const pendingCards = new Set<HTMLElement>();

  /**
   * 构造单张图卡。
   *
   * 关键：序号由 order 参数传入、事件里按 url 动态定位下标，而不是闭包捕获
   * 固定 index —— 这样卡片可以安全复用/增量追加，重排后不会指向旧位置。
   *
   * decoding="async" 让浏览器把大图（后端转出的 2560px AVIF）解码放到后台线程，
   * fetchpriority="low" 避免图集缩略图抢占其它资源的带宽/解码优先级，
   * 二者一起消除「传完几十张后整页卡住」的渲染瓶颈。
   */
  function createImageCard(url: string, order: number): HTMLElement {
    const card = document.createElement('div');
    card.className = 'group relative overflow-hidden rounded-lg border bg-muted';
    card.dataset.imageUrl = url;
    // 卡片只有 200px 左右宽：用服务端缩略图（480px WebP）代替 2560px 原图，
    // 避免几十张图一次性整张解码吃满 CPU/内存导致编辑页滚动、输入卡顿。
    const preview = thumbUrl(url, 480);
    card.innerHTML = `
      <img src="${preview}" alt="" class="aspect-3/4 w-full object-cover" loading="lazy" decoding="async" fetchpriority="low" />
      <div class="absolute inset-x-0 bottom-0 flex items-center justify-center gap-1 bg-black/60 p-1 opacity-0 transition-opacity group-hover:opacity-100">
        <button type="button" data-move="up" class="rounded px-1.5 py-0.5 text-xs text-white hover:bg-white/20">↑</button>
        <button type="button" data-move="down" class="rounded px-1.5 py-0.5 text-xs text-white hover:bg-white/20">↓</button>
        <button type="button" data-remove class="rounded px-1.5 py-0.5 text-xs text-white hover:bg-white/20">✕</button>
      </div>
      <span class="absolute top-1 left-1 rounded bg-black/60 px-1.5 py-0.5 text-[10px] text-white">${order}</span>
    `;

    // 用 url 反查下标：卡片可被增量追加，事件绑定时不锁定位置
    const indexOf = (): number => state.images.indexOf(url);

    card.querySelector('[data-remove]')?.addEventListener('click', () => {
      const i = indexOf();
      if (i < 0) return;
      state.images.splice(i, 1);
      renderImages();
    });
    card.querySelector('[data-move="up"]')?.addEventListener('click', () => {
      const i = indexOf();
      if (i <= 0) return;
      const [item] = state.images.splice(i, 1);
      state.images.splice(i - 1, 0, item);
      renderImages();
    });
    card.querySelector('[data-move="down"]')?.addEventListener('click', () => {
      const i = indexOf();
      if (i < 0 || i >= state.images.length - 1) return;
      const [item] = state.images.splice(i, 1);
      state.images.splice(i + 1, 0, item);
      renderImages();
    });

    return card;
  }

  /** 同步计数与空态提示（上传中即使还没有已完成的图片，也不显示空态） */
  function syncImageSummary(): void {
    if (imagesCount) imagesCount.textContent = String(state.images.length);
    if (imagesEmpty) imagesEmpty.hidden = state.images.length > 0 || pendingCards.size > 0;
  }

  function renderImages(): void {
    if (!imagesHost) return;
    imagesHost.innerHTML = '';

    // 用 DocumentFragment 一次性插入：N 张卡只触发一次 reflow，而非 N 次
    const fragment = document.createDocumentFragment();
    state.images.forEach((url, index) => fragment.appendChild(createImageCard(url, index + 1)));
    imagesHost.appendChild(fragment);

    // 重建后把仍在进行的上传占位卡挂回末尾
    for (const placeholder of pendingCards) imagesHost.appendChild(placeholder);

    syncImageSummary();
    if (autoCover) syncCover();
  }

  /**
   * 上传成功后增量追加新图：已有的卡片（及其已解码的位图）原样保留，
   * 只构造新增的几张，避免 renderImages 全量重建导致的重复解码卡顿。
   * 新卡插在占位卡之前，随后 finally 移除占位卡，顺序自然正确。
   */
  function appendImages(urls: string[]): void {
    if (!imagesHost || urls.length === 0) return;
    const firstNewIndex = state.images.length - urls.length;
    const fragment = document.createDocumentFragment();
    urls.forEach((url, i) => fragment.appendChild(createImageCard(url, firstNewIndex + i + 1)));

    const firstPending = pendingCards.values().next().value as HTMLElement | undefined;
    imagesHost.insertBefore(fragment, firstPending ?? null);

    syncImageSummary();
    if (autoCover) syncCover();
  }

  form.querySelector('[data-add-image-url]')?.addEventListener('click', () => {
    const input = form.querySelector<HTMLInputElement>('[data-image-url]');
    const value = input?.value.trim();
    if (!value) return;
    state.images.push(value);
    if (input) input.value = '';
    renderImages();
  });

  let galleryImport = Promise.resolve();
  let galleryImportsPending = 0;
  const dropZone = form.querySelector<HTMLElement>('[data-gallery-drop]');
  const titleInput = form.querySelector<HTMLInputElement>('input[name="title"]');
  const automatic = new Set<HTMLElement>();
  const touched = new Set<HTMLElement>();
  let matchTimer: number | undefined;
  let matchRequest: AbortController | undefined;

  function scheduleTitleMatch(workChanged = false): void {
    if (!creating || !titleInput) return;
    window.clearTimeout(matchTimer);
    matchRequest?.abort();
    touched.clear();
    for (const select of automatic) {
      if (workChanged && select === coserSelect) continue;
      setValue(select, '');
      automatic.delete(select);
      if (select === workSelect) configureCharacters('', true);
    }
    const title = normalizeNewArticleTitle(titleInput.value);
    if (!title || title.length > 200) return;
    const params = new URLSearchParams({ title });
    const workId = workSelect && getValue(workSelect);
    if (workId) params.set('workId', workId);

    function available(select: HTMLElement | null): select is HTMLElement {
      return !!select?.isConnected && !touched.has(select) && !getValue(select)
        && select.dataset.open !== 'true';
    }

    function fill(select: HTMLElement, option: TitleOption): void {
      upsertOption(select, { value: option.id, label: option.name });
      automatic.add(select);
    }

    matchTimer = window.setTimeout(async () => {
      const controller = new AbortController();
      matchRequest = controller;
      try {
        const response = await fetch('/api/admin-options/article-title?' + params, {
          signal: controller.signal,
        });
        if (!response.ok) return;
        const { data } = await response.json();
        if (!data || controller.signal.aborted) return;
        if (data.coser && available(coserSelect)) fill(coserSelect, data.coser);
        if (!available(characterSelect) || !workSelect || workSelect.dataset.open === 'true') return;
        if (data.work) {
          if (!available(workSelect)) return;
          fill(workSelect, data.work);
          configureCharacters(data.work.id);
        }
        if (data.character && (data.character.workId ?? '') === getValue(workSelect)) {
          fill(characterSelect, data.character);
        }
      } catch {
        // 识别失败时仍可手动选择。
      }
    }, 300);
  }

  function markManual(select: HTMLElement): void {
    automatic.delete(select);
    touched.add(select);
    if (select === characterSelect && workSelect) automatic.delete(workSelect);
  }

  if (creating && titleInput) {
    titleInput.addEventListener('input', () => scheduleTitleMatch());
    for (const select of [coserSelect, workSelect, characterSelect]) {
      if (select) select.addEventListener('input', () => markManual(select));
    }
    titleInput.addEventListener('change', () => {
      titleInput.value = normalizeNewArticleTitle(titleInput.value);
    });
  }
  const zh = form.dataset.locale === 'zh';

  async function uploadGalleryBatch(files: File[]): Promise<void> {
    const placeholders = new Map<File, CardPlaceholder>();
    if (imagesHost) {
      for (const file of files) {
        const placeholder = createCardPlaceholder(file.name);
        placeholders.set(file, placeholder);
        pendingCards.add(placeholder.el);
        imagesHost.appendChild(placeholder.el);
      }
      syncImageSummary();
    }

    try {
      const result = await uploadFiles(
        files,
        message => window.toast?.(message || form?.dataset.msgUpload || '', 'error'),
        {
          preserveOrder: true,
          onProgress: (file, _index, _total, state) => placeholders.get(file)?.update(state),
        },
      );
      state.images.push(...result.urls);
      appendImages(result.urls);
    } finally {
      for (const placeholder of placeholders.values()) {
        pendingCards.delete(placeholder.el);
        placeholder.el.remove();
      }
      syncImageSummary();
    }
  }

  function queueGalleryImport(readFiles: () => Promise<GalleryFile[]>): void {
    galleryImportsPending++;
    dropZone?.setAttribute('aria-busy', 'true');
    galleryImport = galleryImport.then(async () => {
      let files: File[];
      try {
        files = orderGalleryFiles(await readFiles());
      } catch {
        window.toast?.(zh ? '无法读取文件夹，请重新选择。' : 'Could not read the folder. Select it again.', 'error');
        return;
      }
      if (files.length === 0) {
        window.toast?.(zh ? '没有找到可上传的图片。' : 'No images to upload were found.', 'error');
        return;
      }
      for (const batch of galleryUploadBatches(files)) await uploadGalleryBatch(batch);
    }).catch(() => {
      window.toast?.(form?.dataset.msgUpload || '', 'error');
    }).finally(() => {
      galleryImportsPending--;
      if (!galleryImportsPending) dropZone?.removeAttribute('aria-busy');
    });
  }

  form.querySelectorAll<HTMLInputElement>('[data-image-file], [data-image-folder]').forEach(input => {
    if (input.hasAttribute('data-image-folder')) input.setAttribute('webkitdirectory', '');
    input.addEventListener('change', () => {
      const files = Array.from(input.files ?? []);
      input.value = '';
      if (files.length) {
        queueGalleryImport(async () => files.map(file => ({ file, path: file.webkitRelativePath || file.name })));
      }
    });
  });

  form.addEventListener('dragover', event => {
    if (!event.dataTransfer?.types.includes('Files')) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
    dropZone?.setAttribute('data-dragging', '');
  });
  form.addEventListener('dragleave', event => {
    if (!(event.relatedTarget instanceof Node) || !form.contains(event.relatedTarget)) {
      dropZone?.removeAttribute('data-dragging');
    }
  });
  form.addEventListener('drop', event => {
    dropZone?.removeAttribute('data-dragging');
    if (!event.dataTransfer?.types.includes('Files')) return;
    event.preventDefault();
    const { folderTitle, readFiles } = captureGalleryDrop(event.dataTransfer);
    if (folderTitle && titleInput && !titleInput.value.trim()) {
      titleInput.value = creating ? normalizeNewArticleTitle(folderTitle) : folderTitle;
      scheduleTitleMatch();
    }
    queueGalleryImport(readFiles);
  });

  // 单图字段（封面等）：[data-upload-for] → 对应的输入框 + 预览
  form.querySelectorAll<HTMLElement>('[data-upload-for]').forEach((button) => {
    const inputId = button.dataset.uploadFor ?? '';
    const target = document.getElementById(inputId) as HTMLInputElement | null;
    if (!target) return;

    button.addEventListener('click', async () => {
      const files = await pickFiles('image/*', false);
      if (files.length === 0) return;

      // 单图字段没有列表可挂，进度直接写在按钮上：压缩中… → 上传中 45% → 处理中…
      const original = button.innerHTML;
      button.setAttribute('disabled', 'true');
      button.setAttribute('aria-busy', 'true');

      try {
        const result = await uploadFiles(
          files,
          (message) => window.toast?.(message || form?.dataset.msgUpload || '', 'error'),
          { onProgress: (_file, _index, _total, state) => (button.textContent = progressLabel(state)) },
        );
        const url = result.urls[0];
        if (!url) return;

        target.value = url;
        if (target === coverInput) autoCover = false;
        // 预览限定在表单内查找，避免与其它表单的同名 data-preview 串台
        const name = target.dataset.field ?? target.name;
        const preview = form?.querySelector<HTMLImageElement>(`[data-preview="${name}"]`);
        if (preview) {
          preview.src = thumbUrl(url, 240);
          preview.hidden = false;
        }
      } finally {
        button.removeAttribute('disabled');
        button.removeAttribute('aria-busy');
        button.innerHTML = original;
      }
    });
  });

  // ---------------------------------------------------------------- 下载资源
  function downloadRow(row: DownloadRow, index: number): HTMLElement {
    const wrapper = document.createElement('div');
    wrapper.className = 'grid min-w-0 grid-cols-2 gap-2 rounded-lg border p-3';

    wrapper.innerHTML = `
      <input data-f="url" value="${row.url ?? ''}" placeholder="https://" class="bg-muted col-span-2 h-9 min-w-0 rounded-md px-2 text-sm" />
      <input data-f="password" value="${row.password ?? ''}" placeholder="${zh ? '密码' : 'Password'}" class="bg-muted h-9 min-w-0 rounded-md px-2 text-sm" />
      <input data-f="extractionCode" value="${row.extractionCode ?? ''}" placeholder="${zh ? '提取码' : 'Code'}" class="bg-muted h-9 min-w-0 rounded-md px-2 text-sm" />
      <button type="button" data-remove class="text-destructive col-span-2 justify-self-end px-2 text-sm hover:underline">${zh ? '移除' : 'Remove'}</button>
    `;

    // 类型下拉：与 Select.astro 同构，用 createSelect 构造后插到首位
    const typeSelect = createSelect({
      class: 'col-span-2 min-w-0',
      value: row.type,
      options: DOWNLOAD_TYPES.map((type) => ({ value: type, label: type })),
      inputAttrs: { 'data-f': 'type' },
    });
    wrapper.prepend(typeSelect);
    initSelects(wrapper);

    wrapper.querySelectorAll<HTMLInputElement>('[data-f]').forEach((input) => {
      input.addEventListener('input', () => {
        const field = input.dataset.f as keyof DownloadRow;
        if (field === 'type') state.downloads[index].type = input.value;
        else if (field === 'url') state.downloads[index].url = input.value;
        else if (field === 'password') state.downloads[index].password = input.value;
        else if (field === 'extractionCode') {
          state.downloads[index].extractionCode = input.value;
          // 手动改过提取码后不再被自动识别覆盖
          delete input.dataset.auto;
        }
      });
    });

    // 粘贴整段分享文案时：只留链接，抽出提取码，并按域名自动识别网盘类型
    const urlInput = wrapper.querySelector<HTMLInputElement>('[data-f="url"]');
    const codeInput = wrapper.querySelector<HTMLInputElement>('[data-f="extractionCode"]');

    function absorbShareText(): void {
      if (!urlInput) return;
      const share = parseNetdiskShare(urlInput.value);
      if (!share) return;

      if (share.url !== urlInput.value) {
        urlInput.value = share.url;
        state.downloads[index].url = share.url;
      }

      if (share.type && share.type !== state.downloads[index].type) {
        state.downloads[index].type = share.type;
        setValue(typeSelect, share.type, true);
      }

      if (share.extractionCode && codeInput) {
        const autoFilled = codeInput.dataset.auto === 'true';
        if (!codeInput.value.trim() || autoFilled) {
          codeInput.value = share.extractionCode;
          codeInput.dataset.auto = 'true';
          state.downloads[index].extractionCode = share.extractionCode;
        }
      }
    }

    urlInput?.addEventListener('input', absorbShareText);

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
  function configureCharacters(workId: string, preserve = false): void {
    if (!characterSelect) return;
    const url = new URL('/api/admin-options/characters', window.location.origin);
    if (workId) url.searchParams.set('workId', workId);
    characterSelect.dataset.remote = url.href;
    characterSelect.dataset.loadOnOpen = String(Boolean(workId));
    if (!preserve) setOptions(characterSelect, [{ value: '', label: '-' }], '');
  }

  workSelect?.querySelector('[data-select-input]')?.addEventListener('change', () => {
    configureCharacters(getValue(workSelect));
    if (getValue(workSelect)) scheduleTitleMatch(true);
    else if (characterSelect) touched.add(characterSelect);
  });

  form.querySelectorAll<HTMLButtonElement>('[data-clear-relation]').forEach(button => {
    button.addEventListener('click', () => {
      closeAll();
      if (button.dataset.clearRelation === 'work' && workSelect) {
        touched.add(workSelect);
        setOptions(workSelect, [], '');
        configureCharacters('');
      }
      if (characterSelect) {
        touched.add(characterSelect);
        setOptions(characterSelect, [], '');
      }
    });
  });

  // ---------------------------------------------------------------- 内联新建 Coser / 作品 / 角色
  const quickDialog = document.getElementById('quick-create-dialog') as HTMLDialogElement | null;
  const quickForm = document.querySelector<HTMLFormElement>('[data-quick-create-form]');
  const quickTitle = quickDialog?.querySelector<HTMLElement>('#quick-create-dialog-title');
  const quickDescription = quickDialog?.querySelector<HTMLElement>(
    '#quick-create-dialog-description',
  );
  const quickEnrich = quickForm?.querySelector<HTMLElement>('[data-quick-enrich]');

  const targetSelects: Record<string, HTMLElement | null> = {
    coser: coserSelect,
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

  function addOption(select: HTMLElement | null, id: number, name: string): void {
    if (!select) return;
    markManual(select);
    upsertOption(select, { value: String(id), label: name });
  }

  document.addEventListener('click', (event) => {
    const trigger = (event.target as HTMLElement | null)?.closest<HTMLElement>(
      '[data-quick-create]',
    );
    if (!trigger || !quickForm || !quickDialog) return;
    trigger.closest<HTMLElement>('[data-dropdown]')?.setAttribute('data-open', 'false');

    const target = trigger.dataset.quickCreate ?? '';
    if (!targetSelects[target]) return;

    // 角色必须挂在作品下，先选作品再新建
    if (target === 'character' && !(workSelect && getValue(workSelect))) {
      window.toast?.(quickForm.dataset.msgNeedWork ?? '', 'error');
      if (workSelect) focusSelect(workSelect);
      return;
    }

    quickForm.reset();
    const aliasField = quickForm.querySelector<HTMLElement>('[data-quick-aliases]');
    if (aliasField) aliasField.hidden = target === 'coser';
    // 三类实体都支持自动获取资料（Coser 走 X / 微博，作品 / 角色走 Bangumi 百科（含游戏）+ AniList 兜底）
    if (quickEnrich) quickEnrich.hidden = false;
    // 封面只有作品用得上（封面图字段），Coser / 角色不显示
    const coverField = quickForm.querySelector<HTMLElement>('[data-quick-cover-field]');
    if (coverField) coverField.hidden = target !== 'work';
    const targetInput = quickForm.querySelector<HTMLInputElement>('[name="target"]');
    const workInput = quickForm.querySelector<HTMLInputElement>('[name="workId"]');
    if (targetInput) targetInput.value = target;
    if (workInput) {
      workInput.value =
        target === 'character' && workSelect ? getValue(workSelect) : '';
    }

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
    const avatar =
      quickForm.querySelector<HTMLInputElement>('[name="avatar"]')?.value.trim() ?? '';
    const background =
      quickForm.querySelector<HTMLInputElement>('[name="background"]')?.value.trim() ?? '';
    const cover = quickForm.querySelector<HTMLInputElement>('[name="cover"]')?.value.trim() ?? '';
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
          aliases: quickForm.querySelector<HTMLTextAreaElement>('[name="aliases"]')?.value,
          description,
          avatar,
          background,
          cover: cover || undefined,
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

      if (target === 'work') {
        configureCharacters(String(created.id));
        scheduleTitleMatch(true);
      }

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

  // 自动获取资料：Coser 走 X / 微博，角色与作品走 Bangumi 百科（动画/游戏/书籍/三次元）/ AniList 兜底
  quickForm
    ?.querySelector<HTMLButtonElement>('[data-quick-enrich]')
    ?.addEventListener('click', async () => {
      if (!quickForm) return;

      const target = quickForm.querySelector<HTMLInputElement>('[name="target"]')?.value ?? '';
      if (target !== 'coser' && target !== 'character' && target !== 'work') return;
      const name = quickForm.querySelector<HTMLInputElement>('[name="name"]')?.value.trim() ?? '';
      const workId = quickForm.querySelector<HTMLInputElement>('[name="workId"]')?.value ?? '';

      if (!name) {
        window.toast?.(quickForm.dataset.msgNeedName ?? quickForm.dataset.msgFailed ?? '', 'error');
        return;
      }
      if (target === 'character' && !workId) {
        window.toast?.(quickForm.dataset.msgNeedWork ?? '', 'error');
        return;
      }

      const button = quickForm.querySelector<HTMLButtonElement>('[data-quick-enrich]');
      const original = button?.innerHTML ?? '';
      if (button) {
        button.disabled = true;
        button.textContent = quickForm.dataset.msgLoading ?? '...';
      }

      try {
        const params = new URLSearchParams({ target, name });
        if (workId) params.set('workId', workId);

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
          window.toast?.(payload?.message ?? quickForm.dataset.msgFailed ?? '', 'error');
          return;
        }

        const data = payload.data;
        const fill = (selector: string, value?: string): void => {
          if (!value) return;
          const input = quickForm.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector);
          if (input) input.value = value;
        };
        const aliases = quickForm.querySelector<HTMLTextAreaElement>('[name="aliases"]');
        if (aliases && data.aliases) aliases.value = mergeAliases(name, aliases.value, data.aliases);
        fill('[name="description"]', data.description);
        for (const key of ['avatar', 'background'] as const) {
          const selector = `[name="${key}"]`;
          if (target !== 'character' || !quickForm.querySelector<HTMLInputElement>(selector)?.value.trim()) {
            fill(selector, data[key]);
          }
        }
        // 快捷新建弹窗里没有封面字段，但作品补全会带回来；有对应输入框时一并填上
        fill('[name="cover"]', data.cover);
        // 输入的是 @handle / X 链接时，替换成资料里的显示名
        if (target === 'coser' && data.name) fill('[name="name"]', data.name);

        if (target === 'character' && !data.avatar && !data.background) {
          window.toast?.(quickForm.dataset.locale === 'en'
            ? 'Profile found, but no character images were available.'
            : '已获取角色资料，来源未提供可用的角色图片。', 'error');
          return;
        }
        window.toast?.(quickForm.dataset.msgEnriched ?? '', 'success');
      } catch {
        window.toast?.(quickForm.dataset.msgFailed ?? '', 'error');
      } finally {
        if (button) {
          button.disabled = false;
          button.innerHTML = original;
        }
      }
    });

  // ---------------------------------------------------------------- 提交
  const submitButton = form.querySelector<HTMLButtonElement>('[type="submit"]');
  document.addEventListener('keydown', event => {
    if (!form.isConnected || !(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey
      || event.key.toLowerCase() !== 's') return;
    event.preventDefault();
    if (event.repeat || event.isComposing || submitButton?.disabled || document.querySelector('dialog[open]')) return;
    // 与点击保存一致，先提交下拉框中正在输入的自定义名字。
    closeAll(true);
    form.requestSubmit(submitButton ?? undefined);
  });
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (submitButton?.disabled) return;

    if (galleryImportsPending || form.querySelector('[data-upload-for="cover"][aria-busy="true"]')) {
      window.toast?.(form.dataset.locale === 'en' ? 'Wait for images to finish uploading.' : '请等待图片上传完成', 'error');
      return;
    }

    const readValue = (name: string): string =>
      form.querySelector<HTMLInputElement | HTMLTextAreaElement>(`[name="${name}"]`)?.value ?? '';

    const readChecked = (name: string): boolean =>
      Boolean(form.querySelector<HTMLInputElement>(`[name="${name}"]`)?.checked);

    const rawTitle = readValue('title');
    const title = creating ? normalizeNewArticleTitle(rawTitle) : rawTitle.trim();
    // 下拉在 allowCustom 模式下允许直接填名字：数字视为已有 id，其余按名字提交
    const rawCoser = readValue('coserId').trim();
    const rawCharacter = readValue('characterId').trim();
    const coserId = /^\d+$/.test(rawCoser) ? Number(rawCoser) : undefined;
    const coserName = rawCoser && !coserId ? rawCoser : undefined;
    const characterId = /^\d+$/.test(rawCharacter) ? Number(rawCharacter) : undefined;
    const characterName = rawCharacter && !characterId ? rawCharacter : undefined;

    if (!title) {
      window.toast?.(form.dataset.msgTitle ?? '', 'error');
      return;
    }
    if (!coserId && !coserName) {
      window.toast?.(form.dataset.msgCoser ?? '', 'error');
      return;
    }

    const payload: Record<string, unknown> = {
      _action: form.dataset.mode === 'edit' ? 'update' : 'create',
      id: form.dataset.id || undefined,
      locale: form.dataset.locale,
      title,
      summary: readValue('summary'),
      content: readValue('content'),
      coserId,
      coserName,
      workId: readValue('workId') ? Number(readValue('workId')) : null,
      characterId: characterId ?? null,
      characterName,
      cover: autoCover ? state.images[0] ?? '' : readValue('cover').trim(),
      status: readValue('status') || 'PUBLISHED',
      type: readValue('type') || 'image',
      sort: 0,
      viewPrice: Number(readValue('viewPrice')) || 0,
      requireLogin: readChecked('requireLogin'),
      requireFollow: readChecked('requireFollow'),
      requirePayment: readChecked('requirePayment'),
      requireMembership: readChecked('requireMembership'),
      listRequireLogin: readChecked('listRequireLogin'),
      isNsfw: nsfwChanged ? readChecked('isNsfw') : undefined,
      images: state.images,
      downloads: state.downloads,
    };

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

  // 保留编辑页已有角色，展开时按当前作品加载。
  configureCharacters(workSelect ? getValue(workSelect) : '', true);

  renderImages();
  renderDownloads();
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => initArticleForm(), { once: true });
} else {
  initArticleForm();
}

export { initArticleForm };
