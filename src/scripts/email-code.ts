const form = document.querySelector<HTMLFormElement>('[data-register-form]');
const sendButton = form?.querySelector<HTMLButtonElement>('[data-send-code]');
const localeValue = form?.querySelector<HTMLInputElement>('input[name="locale"]')?.value ?? 'zh';

sendButton?.addEventListener('click', async () => {
  const emailInput = form?.querySelector<HTMLInputElement>('input[name="email"]');
  const email = emailInput?.value.trim();
  if (!email || !emailInput?.checkValidity()) {
    emailInput?.focus();
    window.toast?.(form?.dataset.msgInvalidEmail ?? '', 'error');
    return;
  }

  const original = sendButton.textContent ?? '';
  sendButton.disabled = true;

  try {
    const response = await fetch('/api/auth/send-code', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, type: form?.dataset.purpose || 'register', locale: localeValue }),
    });
    const payload = (await response.json()) as { ok?: boolean; message?: string };
    window.toast?.(payload.message ?? '', payload.ok ? 'success' : 'error');
    if (!payload.ok) {
      sendButton.disabled = false;
      return;
    }

    let seconds = 60;
    sendButton.textContent = `${seconds}s`;
    const timer = window.setInterval(() => {
      seconds -= 1;
      if (seconds <= 0) {
        window.clearInterval(timer);
        sendButton.disabled = false;
        sendButton.textContent = original;
      } else {
        sendButton.textContent = `${seconds}s`;
      }
    }, 1000);
  } catch {
    window.toast?.(form?.dataset.msgSendFailed ?? '', 'error');
    sendButton.disabled = false;
  }
});

export {};
