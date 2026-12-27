import { reviewMetadata } from '../lib/article-review';

document.addEventListener('click', async event => {
  const target = event.target instanceof Element && event.target.closest('[data-review-page],[data-review-one]');
  const page = document.querySelector<HTMLButtonElement>('[data-review-page]');
  const summary = document.querySelector<HTMLElement>('[data-review-summary]');
  if (!target || !page || page.disabled || !summary) return;
  const zh = page.dataset.lang === 'zh';
  const root = target === page ? document : target.closest('tr');
  if (!root) return;
  const items = root.querySelectorAll<HTMLElement>('[data-review-item]');
  const buttons = document.querySelectorAll<HTMLButtonElement>('[data-review-page],[data-review-one]');
  buttons.forEach(button => button.disabled = true);
  let checked = 0, flagged = 0, failed = 0;
  try {
    for (const item of items) {
      const tr = item.closest('tr')!;
      summary.textContent = (zh ? '核对中 ' : 'Checking ') + (++checked) + '/' + items.length;
      const cells = tr.querySelectorAll<HTMLElement>('[data-review-field]');
      cells.forEach(cell => cell.textContent = '…');
      try {
        const row = JSON.parse(item.dataset.reviewItem!);
        const response = await fetch('/api/admin-options/article-title?' + new URLSearchParams({title: row.title}), {
          signal: AbortSignal.timeout(10000), cache: 'no-store',
        });
        if (!response.ok) throw new Error();
        const { data } = await response.json();
        if (!data) throw new Error();
        const results = reviewMetadata(row, data, zh);
        if (results.some(result => result.state !== 'match')) flagged++;
        for (const {field, state, label} of results) {
          const cell = tr.querySelector<HTMLElement>('[data-review-field="' + field + '"]')!;
          cell.textContent = label;
          cell.classList.toggle('text-destructive', state === 'issue');
          cell.classList.toggle('text-emerald-600', state === 'match');
          cell.classList.toggle('text-amber-600', state === 'unknown');
        }
      } catch {
        failed++;
        cells.forEach(cell => {
          cell.classList.remove('text-emerald-600', 'text-amber-600');
          cell.classList.add('text-destructive');
          cell.textContent = zh ? '检测失败，请重试' : 'Check failed. Retry';
        });
      }
    }
    summary.textContent = zh
      ? `本次核对 ${checked} 条 · 需复核 ${flagged} 条 · 失败 ${failed} 条`
      : `Checked ${checked} · Review ${flagged} · Failed ${failed}`;
  } finally {
    buttons.forEach(button => button.disabled = false);
  }
});
