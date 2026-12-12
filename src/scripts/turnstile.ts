/**
 * Cloudflare Turnstile 人机验证（原生，无第三方包）。
 * 用法：容器加 data-turnstile + data-sitekey + data-verify-url，
 * 内部用 [data-turnstile-gate] 显示验证区、[data-turnstile-result] 显示验证通过后的内容。
 */

interface TurnstileApi {
  render: (el: HTMLElement, options: Record<string, unknown>) => string;
  remove: (id: string) => void;
  reset: (id: string) => void;
}

declare global {
  interface Window {
    turnstile?: TurnstileApi;
  }
}

const SCRIPT_SRC = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';

let loader: Promise<void> | null = null;

/** 只加载一次 Turnstile 脚本 */
function loadTurnstile(): Promise<void> {
  if (window.turnstile) return Promise.resolve();
  if (loader) return loader;

  loader = new Promise<void>((resolve, reject) => {
    const existing = document.querySelector<HTMLScriptElement>(`script[src^="${SCRIPT_SRC}"]`);
    if (existing) {
      existing.addEventListener('load', () => resolve(), { once: true });
      existing.addEventListener('error', () => reject(new Error('turnstile load error')), {
        once: true,
      });
      return;
    }

    const script = document.createElement('script');
    script.src = SCRIPT_SRC;
    script.async = true;
    script.defer = true;
    script.addEventListener('load', () => resolve(), { once: true });
    script.addEventListener('error', () => reject(new Error('turnstile load error')), {
      once: true,
    });
    document.head.appendChild(script);
  });

  return loader;
}

export function initTurnstileGate(root: ParentNode = document): void {
  root.querySelectorAll<HTMLElement>('[data-turnstile]').forEach((element) => {
    void setup(element);
  });
}

async function setup(root: HTMLElement): Promise<void> {
  const siteKey = root.dataset.sitekey ?? '';
  const verifyUrl = root.dataset.verifyUrl ?? '/api/turnstile/verify';
  const locale = root.dataset.locale ?? 'zh';
  if (!siteKey) return;

  const widgetHost = root.querySelector<HTMLElement>('[data-turnstile-widget]');
  const status = root.querySelector<HTMLElement>('[data-turnstile-status]');
  const retryButton = root.querySelector<HTMLElement>('[data-turnstile-retry]');
  const gate = root.querySelector<HTMLElement>('[data-turnstile-gate]');
  const result = root.querySelector<HTMLElement>('[data-turnstile-result]');
  if (!widgetHost) return;

  const messages = {
    failed: root.dataset.msgFailed ?? '',
    loading: root.dataset.msgLoading ?? '',
    retry: root.dataset.msgRetry ?? '',
  };

  let widgetId: string | null = null;
  let verifying = false;

  function setStatus(text: string, tone: 'muted' | 'error' = 'muted'): void {
    if (!status) return;
    if (!text) {
      status.hidden = true;
      status.textContent = '';
      return;
    }
    status.hidden = false;
    status.textContent = text;
    status.className =
      tone === 'error'
        ? 'text-destructive text-xs'
        : 'text-muted-foreground text-xs';
  }

  /** 重试按钮显隐统一走 hidden 属性，避免与 Button 组件内置的 display 类冲突 */
  function showRetry(): void {
    if (retryButton) retryButton.hidden = false;
  }

  function reveal(): void {
    if (gate) gate.hidden = true;
    if (result) result.hidden = false;
  }

  async function verify(token: string): Promise<void> {
    if (verifying) return;
    verifying = true;
    setStatus(messages.loading);
    try {
      const response = await fetch(verifyUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token, locale }),
      });
      const payload = (await response.json().catch(() => null)) as
        | { ok?: boolean; message?: string }
        | null;

      if (payload?.ok) {
        setStatus('');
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

  retryButton?.addEventListener('click', () => {
    setStatus('');
    retryButton.hidden = true;
    if (widgetId && window.turnstile) window.turnstile.reset(widgetId);
  });

  try {
    await loadTurnstile();
  } catch {
    setStatus(messages.failed, 'error');
    showRetry();
    return;
  }

  if (!window.turnstile) return;

  widgetId = window.turnstile.render(widgetHost, {
    sitekey: siteKey,
    theme: 'auto',
    callback: (token: string) => {
      void verify(token);
    },
    'error-callback': () => setStatus(messages.failed, 'error'),
    'expired-callback': () => {
      setStatus(messages.failed, 'error');
      showRetry();
    },
  });
}
