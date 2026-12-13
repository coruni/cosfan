/**
 * Cloudflare Turnstile 人机验证（原生，无第三方包）。
 * 用法：容器加 data-turnstile + data-sitekey + data-verify-url，
 * 内部用 [data-turnstile-gate] 显示验证区、[data-turnstile-result] 显示验证通过后的内容。
 *
 * 稳定性要点（历史 bug：偶发不渲染组件）：
 * 1. 脚本标签已存在但 load 事件已错过时，不能只挂监听（永远不会触发）→ 轮询等待 API 就绪。
 * 2. 加载失败后必须清空缓存的 Promise，否则「重试」会一直复用一个已 reject 的 loader。
 * 3. render 同步抛错（sitekey 非法 / 容器重复渲染）必须捕获并给出重试入口。
 * 4. 一段时间内仍未渲染出 iframe 就视为失败，避免用户面对空白区域无反馈。
 */

interface TurnstileApi {
  render: (el: HTMLElement, options: Record<string, unknown>) => string | undefined;
  remove: (id: string) => void;
  reset: (id: string) => void;
}

declare global {
  interface Window {
    turnstile?: TurnstileApi;
    onloadTurnstileCallback?: () => void;
  }
}

const SCRIPT_SRC = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
/** 等 API 就绪的最长时间（脚本已插入但 load 事件被错过的情况） */
const API_TIMEOUT = 8_000;
/** 渲染后等待 iframe 出现的超时时间 */
const RENDER_TIMEOUT = 8_000;

let loader: Promise<void> | null = null;
/** 当前这次加载失败时需要执行的清理（移除失效的 script 节点） */
let promiseCleanup: (() => void) | null = null;
const initiated = new WeakSet<HTMLElement>();

/** 轮询等待 window.turnstile 就绪 */
function waitForApi(timeout = API_TIMEOUT): Promise<void> {
  if (window.turnstile) return Promise.resolve();

  return new Promise<void>((resolve, reject) => {
    const started = Date.now();
    const timer = window.setInterval(() => {
      if (window.turnstile) {
        window.clearInterval(timer);
        resolve();
        return;
      }
      if (Date.now() - started > timeout) {
        window.clearInterval(timer);
        reject(new Error('turnstile api timeout'));
      }
    }, 100);
  });
}

/** 只加载一次 Turnstile 脚本；失败后清空缓存并移除死脚本，保证重试真的能重来 */
function loadTurnstile(): Promise<void> {
  if (window.turnstile) return Promise.resolve();
  if (loader) return loader;

  const promise = new Promise<void>((resolve, reject) => {
    let script = document.querySelector<HTMLScriptElement>(`script[src^="${SCRIPT_SRC}"]`);
    let created = false;

    if (!script) {
      script = document.createElement('script');
      script.src = SCRIPT_SRC;
      script.async = true;
      created = true;
      document.head.appendChild(script);
    }

    // 网络层失败要立刻反馈，不必等满轮询超时
    script.addEventListener('error', () => reject(new Error('turnstile script error')), {
      once: true,
    });

    // 不依赖 load 事件：脚本可能早已加载完成（或从 bfcache 恢复），
    // 这里统一以「API 是否挂到 window 上」为准。
    waitForApi(API_TIMEOUT).then(resolve, reject);

    // 失败时清掉这个脚本节点：留着它下次会被判定为「已存在」而复用失败状态
    promiseCleanup = () => {
      if (created) script?.remove();
    };
  });

  loader = promise;
  promise.catch(() => {
    // 清缓存 + 移除死节点，否则重试永远复用一个已 reject 的 loader
    loader = null;
    promiseCleanup?.();
    promiseCleanup = null;
  });

  return promise;
}

export function initTurnstileGate(root: ParentNode = document): void {
  root.querySelectorAll<HTMLElement>('[data-turnstile]').forEach((element) => {
    if (initiated.has(element)) return;
    initiated.add(element);
    void setup(element);
  });
}

async function setup(root: HTMLElement): Promise<void> {
  const siteKey = root.dataset.sitekey ?? '';
  const verifyUrl = root.dataset.verifyUrl ?? '/api/turnstile/verify';
  const locale = root.dataset.locale ?? 'zh';
  if (!siteKey) return;

  const host = root.querySelector<HTMLElement>('[data-turnstile-widget]');
  const status = root.querySelector<HTMLElement>('[data-turnstile-status]');
  const retryButton = root.querySelector<HTMLElement>('[data-turnstile-retry]');
  const gate = root.querySelector<HTMLElement>('[data-turnstile-gate]');
  const result = root.querySelector<HTMLElement>('[data-turnstile-result]');
  if (!host) return;
  /** 固定为非空引用，闭包里不再需要判空 */
  const widgetHost: HTMLElement = host;

  const messages = {
    failed: root.dataset.msgFailed ?? '',
    loading: root.dataset.msgLoading ?? '',
  };

  const articleId = root.dataset.articleId ?? '';
  const downloadsHost = root.querySelector<HTMLElement>('[data-turnstile-downloads]');
  const downloadsError = root.querySelector<HTMLElement>('[data-turnstile-downloads-error]');

  let widgetId: string | null = null;
  let verifying = false;
  let retryBound = false;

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

  async function verify(token: string): Promise<void> {
    if (verifying) return;
    verifying = true;
    setStatus(messages.loading);
    try {
      const response = await fetch(verifyUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token, locale, id: articleId }),
      });
      const payload = (await response.json().catch(() => null)) as
        | { ok?: boolean; message?: string; downloads?: DownloadItem[] }
        | null;

      if (payload?.ok) {
        setStatus('');
        clearDownloads();
        renderDownloads(payload.downloads ?? []);
        reveal();
        return;
      }

      setStatus(payload?.message ?? messages.failed, 'error');
      showRetry();
      if (widgetId && window.turnstile) window.turnstile.reset(widgetId);
    } catch {
      setStatus(messages.failed, 'error');
      showRetry();
    } finally {
      verifying = false;
    }
  }

  /** 真正调用 render；可被重试重复调用 */
  function mount(): void {
    if (!window.turnstile || widgetId) return;

    try {
      // 容器可能残留上次失败留下的 iframe，先清空避免叠加
      widgetHost.innerHTML = '';
      widgetId =
        window.turnstile.render(widgetHost, {
          sitekey: siteKey,
          theme: 'auto',
          callback: (token: string) => {
            void verify(token);
          },
          'error-callback': () => {
            setStatus(messages.failed, 'error');
            showRetry();
          },
          'timeout-callback': () => {
            setStatus(messages.failed, 'error');
            showRetry();
          },
          'expired-callback': () => {
            setStatus(messages.failed, 'error');
            showRetry();
          },
        }) ?? null;
    } catch {
      widgetId = null;
      setStatus(messages.failed, 'error');
      showRetry();
      return;
    }

    // render 返回但仍没插进 iframe（被浏览器拦截 / 网络阻塞）→ 兜底提示
    window.setTimeout(() => {
      if (!widgetHost.querySelector('iframe') && !gate?.hidden) {
        setStatus(messages.failed, 'error');
        showRetry();
      }
    }, RENDER_TIMEOUT);
  }

  function bindRetry(): void {
    if (!retryButton || retryBound) return;
    retryBound = true;
    retryButton.addEventListener('click', () => {
      setStatus('');
      retryButton.hidden = true;

      if (widgetId && window.turnstile) {
        window.turnstile.reset(widgetId);
        return;
      }

      // 之前根本没渲染成功（脚本没加载完 / render 抛错），重新走一遍加载
      void loadTurnstile()
        .then(() => mount())
        .catch(() => {
          setStatus(messages.failed, 'error');
          showRetry();
        });
    });
  }

  bindRetry();

  try {
    await loadTurnstile();
  } catch {
    setStatus(messages.failed, 'error');
    showRetry();
    return;
  }

  mount();
}
