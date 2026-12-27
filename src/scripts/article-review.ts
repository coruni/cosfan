import { fields } from '../lib/article-review';
import { getValue, setOptions, initSelects, closeAll } from './select';

type Field = typeof fields[number];
type Item = { id: string; title: string; version: string; status: string } &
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
  const panels = form.querySelectorAll<HTMLElement>('[data-new-relation]');
  const sheet = form.closest<HTMLElement>('[data-sheet]')!;
  let refreshPending = false;
  new MutationObserver(() => {
    if (refreshPending && sheet.dataset.open !== 'true') location.reload();
  }).observe(sheet, { attributes: true, attributeFilter: ['data-open'] });
  for (const button of buttons) {
    const menu = button.closest<HTMLElement>('[data-dropdown]')!;
    menu.addEventListener('click', event => {
      if ((event.target as Element).closest('[role=menuitem]')) menu.dataset.open = 'false';
    });
  }

  for (const panel of panels) {
    const field = panel.dataset.newRelation as Field;
    const input = panel.querySelector('input')!;
    const add = panel.querySelector<HTMLButtonElement>('[data-add-relation]')!;
    form.querySelector<HTMLButtonElement>('[data-review-create="' + field + '"]')!.onclick = () => {
      panel.hidden = !panel.hidden;
      if (!panel.hidden) input.focus();
    };
    input.onkeydown = event => {
      if (event.key === 'Enter' && !event.isComposing) {
        event.preventDefault();
        add.click();
      }
    };
    add.onclick = async () => {
      if (saving) return;
      const name = input.value.trim();
      const workId = getValue(control('work'));
      if (!name) return input.focus();
      if (field === 'character' && !workId) {
        alert.textContent = zh ? '创建角色前请先选择作品' : 'Select a work first';
        return;
      }
      const original = item;
      saving = true;
      add.disabled = true;
      alert.textContent = '';
      try {
        const response = await fetch('/api/admin-quick-create', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ target: field, name, workId, locale: form.dataset.lang }),
        });
        const result = await response.json();
        if (original !== item) return;
        if (!response.ok || !result.ok || !result.data?.id) {
          alert.textContent = result.message || (zh ? '创建失败' : 'Create failed');
          return;
        }
        if (field === 'character' && workId !== getValue(control('work'))) {
          alert.textContent = zh ? '作品已变更，请重新选择角色' : 'Work changed. Reselect character.';
          return;
        }
        const value = String(result.data.id);
        setOptions(control(field), [{ value, label: result.data.name }], value);
        if (field === 'work') filterCharacters();
        input.value = '';
        panel.hidden = true;
        window.toast?.(result.message || (zh ? '已选中' : 'Selected'), 'success');
      } catch {
        alert.textContent = zh ? '创建失败，请重试' : 'Create failed. Retry.';
      } finally {
        saving = false;
        add.disabled = false;
      }
    };
  }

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
    panels.forEach(panel => {
      panel.hidden = true;
      panel.querySelector('input')!.value = '';
    });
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
    const action = (event.submitter as HTMLButtonElement | null)?.value;
    const next = action === 'next';
    const publish = next || action === 'publish';
    if (Array.from(panels).some(p => !p.hidden && p.querySelector('input')!.value.trim())) {
      alert.textContent = zh ? '请先创建并选中，或收起创建框' : 'Finish or close the create field first.';
      return;
    }
    let warning = false;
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
      if (publish || fields.some(key => values[key] !== (original[key] ? String(original[key].id) : null))) {
        const response = await fetch('/api/admin-options/article-review', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id: original.id, version: original.version, publish, ...values }),
        });
        if (response.status === 409) throw new Error(zh ? '文章已变更，请刷新列表后重试' : 'Article changed. Refresh the list.');
        if (response.status === 422) throw new Error(zh ? '角色与作品不匹配，请重新选择' : 'Character and work do not match.');
        if (!response.ok) throw new Error();
        const result = await response.json();
        if (!result.ok) throw new Error();
        warning = result.warning;
        if (result.status === 'PUBLISHED') {
          const badge = button.closest('tr')!.querySelector<HTMLElement>('[data-review-status]')!;
          badge.textContent = form.dataset.published!;
          badge.dataset.variant = 'default';
          if (new URLSearchParams(location.search).get('status') === 'PENDING') {
            refreshPending = true;
            if (sheet.dataset.open !== 'true') location.reload();
          }
        }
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
        button.closest('[data-dropdown]')?.querySelector<HTMLElement>('[data-dropdown-trigger]')?.focus({preventScroll:true});
      }
      if (warning) window.toast?.(zh ? '已发布，后台处理异常，请检查审核队列' : 'Published. Check moderation queue.', 'error');
      else window.toast?.(publish ? (zh ? '已发布' : 'Published') : (zh ? '已保存' : 'Saved'), 'success');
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
