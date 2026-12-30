import ProofWorker from './download.worker?worker';
import { isDownloadChallenge } from '../lib/download-proof';

const initiated = new WeakSet<HTMLElement>();

export function initDownloadProofGate(root: ParentNode = document): void {
  root.querySelectorAll<HTMLElement>('[data-download-proof]').forEach((element) => {
    if (initiated.has(element)) return;
    initiated.add(element);
    void setup(element);
  });
}

async function setup(root: HTMLElement): Promise<void> {
  const locale = root.dataset.locale ?? 'zh';

  const status = root.querySelector<HTMLElement>('[data-download-proof-status]');
  const retryButton = root.querySelector<HTMLElement>('[data-download-proof-retry]');
  const gate = root.querySelector<HTMLElement>('[data-download-proof-gate]');
  const result = root.querySelector<HTMLElement>('[data-download-proof-result]');

  const messages = {
    failed: root.dataset.msgFailed ?? '',
    loading: root.dataset.msgLoading ?? '',
  };

  const articleId = root.dataset.articleId ?? '';
  const downloadsHost = root.querySelector<HTMLElement>('[data-download-proof-downloads]');
  const downloadsError = root.querySelector<HTMLElement>('[data-download-proof-downloads-error]');


  function setStatus(text: string, tone: 'muted' | 'error' = 'muted'): void {
    if (!status) return;
    if (!text) {
      status.hidden = true;
      status.textContent = '';
      return;
    }
    status.hidden = false;
    status.textContent = text;
    status.className = tone === 'error' ? 'text-destructive text-xs' : 'text-muted-foreground text-xs';
  }

  /** 重试按钮显隐统一走 hidden 属性，避免与 Button 组件内置的 display 类冲突 */
  function showRetry(): void {
    if (retryButton) retryButton.hidden = false;
  }

  function reveal(): void {
    if (gate) gate.hidden = true;
    if (result) result.hidden = false;
  }

  interface DownloadItem {
    type?: string;
    url?: string;
    password?: string;
    extractionCode?: string;
    typeLabel?: string;
  }

  /** 清掉可能的旧内容，避免重复验证后叠加 */
  function clearDownloads(): void {
    if (downloadsHost) downloadsHost.textContent = '';
    if (downloadsError) {
      downloadsError.hidden = true;
      downloadsError.textContent = '';
    }
  }

  /**
   * 渲染下载项。
   * 服务端只下发数据、不下发 HTML，所以这里全部走 textContent + createElement，
   * 绝不拼接内置字符串，避免网盘地址 / 提取码里的特殊字符造成 XSS。
   */
  function renderDownloads(items: DownloadItem[]): void {
    if (!downloadsHost) return;

    for (const item of items) {
      const wrap = document.createElement('div');
      wrap.className = 'flex flex-col items-center gap-1.5';

      const link = document.createElement('a');
      link.href = item.url || '#';
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.className =
        'min-w-[190px] rounded-md bg-black px-8 py-2.5 text-center text-sm font-medium text-white transition-opacity hover:opacity-80';
      link.textContent = item.typeLabel || item.type || '';
      wrap.appendChild(link);

      const hasPassword = Boolean(item.password);
      const hasCode = Boolean(item.extractionCode);
      if (hasPassword || hasCode) {
        const box = document.createElement('div');
        box.className =
          'text-muted-foreground flex flex-wrap items-center justify-center gap-3 text-xs';

        const addCopyable = (label: string, value: string) => {
          const span = document.createElement('span');
          span.className = 'inline-flex items-center gap-1';
          span.appendChild(document.createTextNode(`${label}: `));

          const code = document.createElement('code');
          code.className = 'bg-muted rounded px-1 py-0.5 font-mono';
          code.textContent = value;
          span.appendChild(code);

          const button = document.createElement('button');
          button.type = 'button';
          button.dataset.copy = value;
          button.dataset.copied = root.dataset.msgCopied ?? '';
          button.setAttribute('aria-label', label);
          button.className = 'text-muted-foreground hover:text-foreground inline-flex cursor-pointer';
          button.textContent = '⧉';
          span.appendChild(button);

          box.appendChild(span);
        };

        if (hasPassword) addCopyable(root.dataset.msgPassword ?? '', String(item.password));
        if (hasCode) addCopyable(root.dataset.msgExtractionCode ?? '', String(item.extractionCode));

        wrap.appendChild(box);
      }

      downloadsHost.appendChild(wrap);
    }
  }

  class VerificationError extends Error {}

  async function request(fields: Record<string, unknown>, controller: AbortController) {
    const timeout = window.setTimeout(() => controller.abort('timeout'), 15000);
    try {
      const response = await fetch('/api/download-proof', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ locale, id: articleId, ...fields }),
        signal: controller.signal,
      });
      const body = await response.json();
      if (!response.ok || body?.ok !== true) {
        throw new VerificationError(typeof body?.message === 'string' ? body.message : messages.failed);
      }
      return body;
    } finally {
      clearTimeout(timeout);
    }
  }

  let active: AbortController | undefined;
  async function verify() {
    if (active || !root.isConnected) return;
    const controller = new AbortController();
    active = controller;
    const { signal } = controller;
    if (retryButton) retryButton.hidden = true;
    setStatus(root.dataset.msgVerifying ?? messages.loading);
    let worker: Worker | undefined;
    let timer: number | undefined;
    try {
      const { challenge } = await request({ action: 'challenge' }, controller);
      if (!isDownloadChallenge(challenge)) throw new Error(messages.failed);
      const computation = worker = new ProofWorker();
      const nonce = await new Promise<number>((resolve, reject) => {
        const fail = () => reject(new Error(messages.failed));
        timer = window.setTimeout(fail, 90000);
        signal.addEventListener('abort', fail, { once: true });
        computation.onmessage = ({ data }) =>
          Number.isSafeInteger(data) && data >= 0 ? resolve(data) : fail();
        computation.onerror = computation.onmessageerror = fail;
        computation.postMessage(challenge);
      });
      worker.terminate();
      worker = undefined;
      clearTimeout(timer);
      setStatus(messages.loading);
      const payload = await request({ challenge: challenge.id, nonce }, controller);
      if (!Array.isArray(payload.downloads) || !payload.downloads.length) throw new Error(messages.failed);
      clearDownloads();
      renderDownloads(payload.downloads);
      reveal();
    } catch (error) {
      if (signal.aborted && signal.reason !== 'timeout') return;
      setStatus(error instanceof VerificationError ? error.message : messages.failed, 'error');
      showRetry();
    } finally {
      clearTimeout(timer);
      worker?.terminate();
      active = undefined;
    }
  }

  window.addEventListener('pagehide', () => active?.abort());
  window.addEventListener('pageshow', (event) => {
    if (event.persisted && !gate?.hidden) void verify();
  });
  retryButton?.addEventListener('click', verify);
  await verify();
}
