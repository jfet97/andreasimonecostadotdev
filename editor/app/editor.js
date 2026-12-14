// @ts-check
/**
 * @typedef {{ title: string, description: string, lang: 'en' | 'it', slug: string, date: string, translation: string,
 *   series: string[], categories: string[], tags: string[], body: string }} Fields
 * @typedef {{ id: string, revision: number, fields: Fields, published: object | null,
 *   submission: { state: string, pr?: number, prUrl?: string } | null }} Draft
 * @typedef {{ state: string, revision: number, pull?: { number: number, url: string, revision?: number },
 *   checks?: { name: string, status: string, conclusion: string | null, url: string }[],
 *   autoMerge?: boolean, release?: string, warning?: string }} Status
 */

const element = (/** @type {string} */ id) => /** @type {HTMLElement} */ (document.getElementById(id));
const input = (/** @type {string} */ id) => /** @type {HTMLInputElement} */ (document.getElementById(id));
const form = /** @type {HTMLFormElement} */ (element('draft-form'));
const preview = /** @type {HTMLIFrameElement} */ (element('preview'));
const workspace = element('workspace');
const wide = matchMedia('(min-width: 64rem)');
const lists = /** @type {const} */ (['series', 'categories', 'tags']);
const lines = /** @type {const} */ (['title', 'description', 'slug', 'date', 'translation']);

/** @type {{ draft: Draft | null, dirty: boolean, saving: Promise<void> | null, saveTimer?: number, previewTimer?: number, statusTimer?: number, previewStale: boolean }} */
const state = { draft: null, dirty: false, saving: null, previewStale: true };

class ApiError extends Error {
  /** @param {number} status @param {any} data */
  constructor(status, data) {
    super(data?.error ?? `The editor answered HTTP ${status}.`);
    this.status = status;
    this.data = data;
  }
}

/** @param {string} path @param {{ method?: string, body?: unknown }} [options] */
async function api(path, { method = 'GET', body } = {}) {
  const response = await fetch(`/editor${path}`, {
    method,
    cache: 'no-store',
    headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await response.json().catch(() => ({}));
  if (response.status === 401) {
    // the session ended: the editor page shows the sign-in again
    location.reload();
  }
  if (!response.ok) throw new ApiError(response.status, data);
  return data;
}

/** @param {string} message @param {{ label: string, run: () => void }} [action] */
function showError(message, action) {
  element('error-text').textContent = message;
  const button = element('error-action');
  button.hidden = !action;
  if (action) {
    button.textContent = action.label;
    button.onclick = () => { element('error').hidden = true; action.run(); };
  }
  element('error').hidden = false;
}

const clearError = () => { element('error').hidden = true; };

/** @param {string} title @param {string} text @param {string} confirmLabel @returns {Promise<boolean>} */
function confirmAction(title, text, confirmLabel) {
  const dialog = /** @type {HTMLDialogElement} */ (element('confirm'));
  element('confirm-title').textContent = title;
  element('confirm-text').textContent = text;
  element('confirm-ok').textContent = confirmLabel;
  dialog.returnValue = '';
  dialog.showModal();
  return new Promise((resolve) => dialog.addEventListener('close', () => resolve(dialog.returnValue === 'ok'), { once: true }));
}

// theme: the same stored choice as the site's own switch
const root = document.documentElement;
const themeSelect = /** @type {HTMLSelectElement} */ (element('theme'));
function storedTheme() {
  try {
    const value = localStorage.getItem('editorial-theme');
    return value === 'light' || value === 'dark' ? value : 'system';
  } catch {
    return 'system';
  }
}
function applyTheme(/** @type {string} */ theme) {
  if (theme === 'light' || theme === 'dark') root.dataset.theme = theme;
  else delete root.dataset.theme;
}
themeSelect.value = storedTheme();
applyTheme(themeSelect.value);
themeSelect.addEventListener('change', () => {
  applyTheme(themeSelect.value);
  try { localStorage.setItem('editorial-theme', themeSelect.value); } catch {}
  state.previewStale = true;
  schedulePreview(0);
});

/** The site's slug rule for series and tags, applied to titles. */
const slugify = (/** @type {string} */ text) => text.toLowerCase().normalize('NFC')
  .replace(/[^\p{L}\p{N}\s-]/gu, '').trim().replace(/[\s-]+/g, '-');

/** @returns {Fields} */
function readForm() {
  const value = (/** @type {string} */ name) => input(name).value;
  const lang = /** @type {HTMLInputElement | null} */ (form.querySelector('input[name="lang"]:checked'))?.value === 'it' ? 'it' : 'en';
  /** @type {any} */
  const fields = { lang, body: /** @type {HTMLTextAreaElement} */ (element('body')).value };
  for (const name of lines) fields[name] = value(name);
  for (const name of lists) fields[name] = value(name).split(',').map((item) => item.trim()).filter(Boolean);
  return fields;
}

/** @param {Draft} draft */
function fillForm(draft) {
  const { fields } = draft;
  for (const name of lines) input(name).value = fields[name];
  for (const name of lists) input(name).value = fields[name].join(', ');
  for (const radio of form.querySelectorAll('input[name="lang"]')) {
    /** @type {HTMLInputElement} */ (radio).checked = /** @type {HTMLInputElement} */ (radio).value === fields.lang;
  }
  /** @type {HTMLTextAreaElement} */ (element('body')).value = fields.body;
  const locked = Boolean(draft.published);
  input('slug').readOnly = locked;
  for (const radio of form.querySelectorAll('input[name="lang"]')) /** @type {HTMLInputElement} */ (radio).disabled = locked;
  /** @type {HTMLDetailsElement} */ (element('details')).open = !fields.title || !fields.slug;
  markProblems([]);
}

/** @param {{ field: string, message: string }[]} problems */
function markProblems(problems) {
  const list = element('problems');
  list.replaceChildren(...problems.map(({ message }) => Object.assign(document.createElement('li'), { textContent: message })));
  for (const control of form.querySelectorAll('input, textarea')) control.removeAttribute('aria-invalid');
  for (const { field } of problems) document.getElementById(field)?.setAttribute('aria-invalid', 'true');
  if (problems.some(({ field }) => ['title', 'slug', 'date', 'translation'].includes(field))) {
    /** @type {HTMLDetailsElement} */ (element('details')).open = true;
  }
}

function setSaveState(/** @type {string} */ text) {
  element('save-state').textContent = text;
}

/** Saves the form now, waiting for any save in flight. */
async function save() {
  while (state.saving) await state.saving;
  const draft = state.draft;
  if (!draft || !state.dirty) return;
  window.clearTimeout(state.saveTimer);
  state.dirty = false;
  setSaveState('Saving...');
  state.saving = (async () => {
    try {
      const result = await api(`/api/drafts/${draft.id}`, { method: 'PUT', body: { revision: draft.revision, fields: readForm() } });
      if (state.draft?.id !== draft.id) return;
      state.draft = result.draft;
      setSaveState(state.dirty ? 'Unsaved changes' : `Saved privately, version ${result.draft.revision}`);
      state.previewStale = true;
      schedulePreview(1200);
    } catch (error) {
      state.dirty = true;
      setSaveState('Not saved');
      if (error instanceof ApiError && error.status === 409 && error.data?.draft) {
        showError(error.message, {
          label: 'Load the latest version',
          run: () => { state.dirty = false; state.draft = error.data.draft; fillForm(error.data.draft); setSaveState('Loaded the latest version'); schedulePreview(0); },
        });
      } else {
        showError(error instanceof Error ? error.message : String(error));
      }
      throw error;
    } finally {
      state.saving = null;
    }
  })();
  await state.saving;
}

const saveQuietly = () => save().catch(() => {});

let titleSlug = '';
form.addEventListener('input', (event) => {
  if (!state.draft) return;
  const target = /** @type {HTMLInputElement} */ (event.target);
  // the slug follows the title until it is edited by hand
  if (target.id === 'title' && !state.draft.published) {
    const slug = input('slug');
    if (!slug.value || slug.value === titleSlug) slug.value = slugify(target.value);
    titleSlug = slugify(target.value);
  }
  if (target.getAttribute('aria-invalid')) target.removeAttribute('aria-invalid');
  state.dirty = true;
  setSaveState('Unsaved changes');
  window.clearTimeout(state.saveTimer);
  state.saveTimer = window.setTimeout(saveQuietly, 800);
});
form.addEventListener('submit', (event) => event.preventDefault());
window.addEventListener('beforeunload', (event) => {
  if (state.dirty || state.saving) event.preventDefault();
});

// panes: one at a time on narrow screens, side by side on wide ones
const previewVisible = () => wide.matches || workspace.dataset.show === 'preview';
for (const button of document.querySelectorAll('.panes button')) {
  button.addEventListener('click', () => {
    const show = /** @type {HTMLElement} */ (button).dataset.show ?? 'write';
    workspace.dataset.show = show;
    for (const other of document.querySelectorAll('.panes button')) {
      other.setAttribute('aria-pressed', String(other === button));
    }
    if (show === 'preview') schedulePreview(0);
  });
}
wide.addEventListener('change', () => schedulePreview(0));

/** @param {number} delay */
function schedulePreview(delay) {
  window.clearTimeout(state.previewTimer);
  if (!state.draft || !state.previewStale || !previewVisible()) return;
  state.previewTimer = window.setTimeout(renderPreview, delay);
}

async function renderPreview() {
  const draft = state.draft;
  if (!draft) return;
  try {
    await save();
  } catch {
    return;
  }
  if (state.draft?.id !== draft.id) return;
  state.previewStale = false;
  if (!state.draft.fields.title || !state.draft.fields.slug) {
    preview.removeAttribute('src');
    element('preview-state').textContent = 'Add a title and a slug to see the preview.';
    return;
  }
  element('preview-state').textContent = 'Rendering the preview...';
  const url = new URL(`/editor/preview/drafts/${state.draft.id}`, location.origin);
  url.searchParams.set('version', String(state.draft.revision));
  url.searchParams.set('theme', themeSelect.value);
  preview.src = url.pathname + url.search;
}
preview.addEventListener('load', () => {
  if (!preview.src) return;
  const version = new URL(preview.src).searchParams.get('version');
  const failed = preview.contentDocument?.title === 'Preview failed';
  element('preview-state').textContent = failed ? 'The preview failed. The reason is shown below.' : `Preview of version ${version}`;
});
element('refresh-preview').addEventListener('click', () => {
  state.previewStale = true;
  schedulePreview(0);
});

const prLink = (/** @type {Status} */ status) => {
  const link = document.createElement('a');
  link.href = status.pull?.url ?? '#';
  link.textContent = `pull request #${status.pull?.number}`;
  link.rel = 'noreferrer';
  link.target = '_blank';
  return link;
};

/** @param {Status} status */
function describe(status) {
  /** @type {(string | Node)[]} */
  const parts = [];
  const pr = () => prLink(status);
  switch (status.state) {
    case 'unpublished': parts.push('Not published yet. Publish opens a pull request against main; it merges after the checks pass.'); break;
    case 'published': parts.push('Published. Publish again to submit changes.'); break;
    case 'checks-pending': parts.push('Checks are running on ', pr(), '.'); break;
    case 'checks-failed': parts.push('Checks failed on ', pr(), '. Fix the article and publish again.'); break;
    case 'checks-passed': parts.push('Checks passed on ', pr(), status.autoMerge ? '. GitHub is merging it.' : '. It is waiting to merge.'); break;
    case 'behind': parts.push(pr(), ' is behind main. Publish again to update it.'); break;
    case 'conflict': parts.push(pr(), ' conflicts with main. Resolve it on GitHub.'); break;
    case 'closed': parts.push(pr(), ' was closed without merging. Publish again to open a new one.'); break;
    case 'merged':
      parts.push('Merged ', pr(), '. ');
      parts.push(status.release === 'passed' ? 'The release image is ready, and the site picks it up shortly.'
        : status.release === 'failed' ? 'The release build failed. Check it on GitHub.' : 'The release image is building.');
      break;
    default: parts.push(status.state);
  }
  if (status.pull?.revision && state.draft && status.pull.revision < state.draft.revision && !['merged', 'closed'].includes(status.state)) {
    parts.push(` The pull request has version ${status.pull.revision}; this draft is at version ${state.draft.revision}.`);
  }
  if (status.warning) parts.push(` ${status.warning}`);
  return parts;
}

/** @param {Status} status */
function showStatus(status) {
  element('publish-state').replaceChildren(...describe(status));
  const checks = (status.checks ?? []).map((run) => {
    const item = document.createElement('li');
    const outcome = run.status === 'completed' ? run.conclusion ?? 'done' : run.status.replace('_', ' ');
    item.className = run.conclusion === 'success' ? 'passed' : run.status === 'completed' && !['neutral', 'skipped', 'success'].includes(run.conclusion ?? '') ? 'failed' : '';
    const link = Object.assign(document.createElement('a'), { href: run.url, textContent: run.name, rel: 'noreferrer', target: '_blank' });
    item.append(link, `: ${outcome}`);
    return item;
  });
  element('checks').replaceChildren(...checks);
  window.clearTimeout(state.statusTimer);
  const waiting = ['checks-pending', 'checks-passed'].includes(status.state) || (status.state === 'merged' && status.release === 'pending');
  if (waiting) state.statusTimer = window.setTimeout(refreshStatus, 20_000);
}

async function refreshStatus() {
  const draft = state.draft;
  if (!draft) return;
  try {
    const status = await api(`/api/drafts/${draft.id}/status`);
    if (state.draft?.id === draft.id) showStatus(status);
  } catch (error) {
    showError(error instanceof Error ? error.message : String(error));
  }
}
element('refresh-status').addEventListener('click', refreshStatus);

element('publish').addEventListener('click', async () => {
  const button = /** @type {HTMLButtonElement} */ (element('publish'));
  if (!state.draft) return;
  clearError();
  try {
    await save();
  } catch {
    return;
  }
  const { fields } = /** @type {Draft} */ (state.draft);
  const confirmed = await confirmAction(
    'Publish this article?',
    `"${fields.title || 'Untitled'}" goes to a pull request against main. GitHub merges it after the checks pass, and the site updates after the release.`,
    'Publish',
  );
  if (!confirmed || !state.draft) return;
  button.disabled = true;
  element('publish-state').textContent = 'Submitting...';
  try {
    showStatus(await api(`/api/drafts/${state.draft.id}/publish`, { method: 'POST', body: { revision: state.draft.revision } }));
    markProblems([]);
    const { draft } = await api(`/api/drafts/${state.draft.id}`);
    state.draft = draft;
  } catch (error) {
    if (error instanceof ApiError && error.data?.problems) markProblems(error.data.problems);
    element('publish-state').textContent = '';
    showError(error instanceof Error ? error.message : String(error));
    refreshStatus();
  } finally {
    button.disabled = false;
  }
});

element('delete').addEventListener('click', async () => {
  if (!state.draft) return;
  const confirmed = await confirmAction('Delete this draft?', 'The private draft is removed. Published articles stay on the site.', 'Delete draft');
  if (!confirmed || !state.draft) return;
  try {
    await api(`/api/drafts/${state.draft.id}`, { method: 'DELETE', body: { revision: state.draft.revision } });
    state.draft = null;
    state.dirty = false;
    location.hash = '#/';
  } catch (error) {
    showError(error instanceof Error ? error.message : String(error));
  }
});

const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });

async function showList() {
  element('draft-view').hidden = true;
  element('list-view').hidden = false;
  document.title = 'Drafts | Site editor';
  const { drafts } = await api('/api/drafts');
  element('list-empty').hidden = drafts.length > 0;
  element('drafts').replaceChildren(...drafts.map((/** @type {any} */ draft) => {
    const item = document.createElement('li');
    const link = Object.assign(document.createElement('a'), { href: `#/drafts/${draft.id}` });
    const title = Object.assign(document.createElement('strong'), { textContent: draft.title || 'Untitled draft' });
    const state = draft.submission?.state === 'open' ? `pull request #${draft.submission.pr} open`
      : draft.published ? 'published' : 'private draft';
    const meta = Object.assign(document.createElement('span'), {
      textContent: `${draft.lang === 'it' ? 'Italiano' : 'English'}, ${state}, edited ${dateFormat.format(new Date(draft.updatedAt))}`,
    });
    link.append(title, meta);
    item.append(link);
    return item;
  }));
}

/** @param {string} id */
async function showDraft(id) {
  element('list-view').hidden = true;
  const { draft } = await api(`/api/drafts/${encodeURIComponent(id)}`);
  state.draft = draft;
  state.dirty = false;
  state.previewStale = true;
  titleSlug = slugify(draft.fields.title);
  fillForm(draft);
  preview.removeAttribute('src');
  element('preview-state').textContent = '';
  element('publish-state').textContent = '';
  element('checks').replaceChildren();
  setSaveState(`Saved privately, version ${draft.revision}`);
  document.title = `${draft.fields.title || 'Untitled draft'} | Site editor`;
  element('draft-view').hidden = false;
  schedulePreview(0);
  refreshStatus();
}

async function route() {
  clearError();
  window.clearTimeout(state.statusTimer);
  await saveQuietly();
  const match = /^#\/drafts\/([0-9a-f]{16})$/.exec(location.hash);
  try {
    if (match) await showDraft(match[1]);
    else {
      state.draft = null;
      await showList();
    }
  } catch (error) {
    showError(error instanceof Error ? error.message : String(error), { label: 'Back to drafts', run: () => { location.hash = '#/'; } });
  }
}
window.addEventListener('hashchange', route);

element('new-draft').addEventListener('click', async () => {
  try {
    const { draft } = await api('/api/drafts', { method: 'POST' });
    location.hash = `#/drafts/${draft.id}`;
  } catch (error) {
    showError(error instanceof Error ? error.message : String(error));
  }
});

element('sign-out').addEventListener('click', async () => {
  await saveQuietly();
  await api('/auth/logout', { method: 'POST' }).catch(() => {});
  location.assign('/editor/');
});

api('/api/session').then(({ login }) => { element('account').textContent = login; }, () => {});
route();
