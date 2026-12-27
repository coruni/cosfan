import { fields } from '../lib/article-review';
import { getValue, setOptions, initSelects, closeAll } from './select';

type Field = typeof fields[number];
type Item = { id: string; title: string; version: string } &
  Record<Field, { id: string; name: string } | null>;

function initReview(form: HTMLFormElement) {
  const zh = form.dataset.lang === 'zh';
  const buttons = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-review-item]'));
  const alert = form.querySelector<HTMLElement>('[role=alert]')!;
  const submit = form.querySelectorAll<HTMLButtonElement>('button[type=submit]');
  const control = (key: Field) => form.querySelector<HTMLElement>('[data-select-name="' + key + '"]')!;
  let active: HTMLButtonElement;
  let item: Item;
  let saving = false;
  initSelects(form);

  function filterCharacters() {
    const work = getValue(control('work'));
    const el = control('character');
    el.dataset.remote = '/api/admin-options/characters' + (work ? '?workId=' + work : '');
    el.dataset.loadOnOpen = String(Boolean(work));
    setOptions(el, [], '');
  }
  control('work').querySelector('[data-select-input]')!.addEventListener('change', filterCharacters);
  form.querySelectorAll<HTMLElement>('[data-review-clear]').forEach(button => {
    button.onclick = () => {
      const key = button.dataset.reviewClear as Field;
      setOptions(control(key), [], '');
      if (key === 'work') filterCharacters();
    };
  });

  function load(button: HTMLButtonElement) {
    closeAll();
    active = button;
    item = JSON.parse(button.dataset.reviewItem!);
    alert.textContent = '';
    form.querySelector('[data-review-title]')!.textContent = item.title;
    form.querySelector('[data-review-id]')!.textContent =
      '#' + item.id + ' · ' + (buttons.indexOf(button) + 1) + ' / ' + buttons.length;
    for (const key of fields) {
      const ref = item[key];
      setOptions(control(key), ref ? [{value: String(ref.id), label: ref.name}] : [], String(ref?.id ?? ''));
      if (key === 'work') filterCharacters();
    }
    form.querySelector<HTMLButtonElement>('button[value=next]')!.hidden = button === buttons.at(-1);
    form.parentElement?.scrollTo(0, 0);
  }
  buttons.forEach(button => button.addEventListener('click', () => load(button)));

  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (saving || !active) return;
    const next = (event.submitter as HTMLButtonElement | null)?.value === 'next';
    const button = active;
    const original = item;
    const values = Object.fromEntries(fields.map(key => [key, getValue(control(key)) || null]));
    if (!values.coser) {
      alert.textContent = zh ? '请选择 Coser' : 'Choose a Coser';
      return;
    }
    saving = true;
    alert.textContent = '';
    submit.forEach(b => b.disabled = true);
    try {
      if (fields.some(key => values[key] !== (original[key] ? String(original[key].id) : null))) {
        const response = await fetch('/api/admin-options/article-review', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id: original.id, version: original.version, ...values }),
        });
        if (response.status === 409) throw new Error(zh ? '文章已变更，请刷新列表后重试' : 'Article changed. Refresh the list.');
        if (response.status === 422) throw new Error(zh ? '角色与作品不匹配，请重新选择' : 'Character and work do not match.');
        if (!response.ok) throw new Error();
        const result = await response.json();
        if (!result.ok) throw new Error();
        button.dataset.reviewItem = JSON.stringify({ ...original, ...result });
        for (const key of fields) {
          button.closest('tr')!.querySelector('[data-review-field="' + key + '"]')!.textContent = result[key]?.name ?? '—';
        }
      }
      if (original !== item) return;
      const following = buttons[buttons.indexOf(button) + 1];
      if (next && following) load(following);
      else {
        form.querySelector<HTMLButtonElement>('[data-sheet-close]')!.click();
        button.focus({preventScroll:true});
      }
      window.toast?.(zh ? '核对完成' : 'Reviewed', 'success');
    } catch (error) {
      const message = error instanceof Error && !(error instanceof TypeError) && error.message
        || (zh ? '保存失败，请重试' : 'Save failed. Retry.');
      if (original === item && form.closest('[data-open=true]')) alert.textContent = message;
      else window.toast?.(message, 'error');
    } finally {
      saving = false;
      submit.forEach(b => b.disabled = false);
    }
  });
}

document.querySelectorAll<HTMLFormElement>('[data-review-form]').forEach(initReview);
