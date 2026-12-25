// @ts-check
/**
 * @typedef {{ title: string, description: string, lang: 'en' | 'it', slug: string, date: string, translation: string,
 *   series: string[], categories: string[], tags: string[], body: string }} Fields
 * @typedef {{ id: string, revision: number, fields: Fields, path: string | null, published: object | null,
 *   submission: { state: string, pr?: number, prUrl?: string } | null, source?: { path: string } | null }} Draft
 * @typedef {{ state: string, revision: number, pull?: { number: number, url: string, revision?: number },
 *   checks?: { name: string, status: string, conclusion: string | null, url: string }[],
 *   autoMerge?: boolean, open?: boolean, release?: string, warning?: string }} Status
 * @typedef {{ id: string, title: string, lang: 'en' | 'it', updatedAt: string, path: string | null, changed: boolean | null,
 *   submission: { state: string, pr?: number } | null, published: boolean, editing: boolean }} DraftSummary
 */

const element = (/** @type {string} */ id) => /** @type {HTMLElement} */ (document.getElementById(id));
const input = (/** @type {string} */ id) => /** @type {HTMLInputElement} */ (document.getElementById(id));
const form = /** @type {HTMLFormElement} */ (element('draft-form'));
const preview = /** @type {HTMLIFrameElement} */ (element('preview'));
const workspace = element('workspace');
const wide = matchMedia('(min-width: 64rem)');
const lists = /** @type {const} */ (['series', 'categories', 'tags']);
const lines = /** @type {const} */ (['title', 'description', 'slug', 'date', 'translation']);

/**
 * view counts navigations: a result that arrives after the owner moved to another view is dropped.
 * @type {{ draft: Draft | null, view: number, dirty: boolean, saving: Promise<void> | null, saveTimer?: number, previewTimer?: number, statusTimer?: number, previewStale: boolean }}
 */
const state = { draft: null, view: 0, dirty: false, saving: null, previewStale: true };

/** colors the article's text again after a script changed it; the text stays plain until the colors have loaded */
let paintBody = () => {};
import(/** @type {any} */ ('./colors.js')).then(({ colorMarkdown }) => {
  paintBody = colorMarkdown(element('body'), element('body-colors'), element('body-box'));
}).catch(() => {});

/** why the end of the session may not last, when the editor said so: a reload would hide it */
let endWarning = '';

/** whether the page says that the session ended */
let signedOut = false;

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
  if (data.sessionEnded) endWarning = data.error;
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

/** @param {unknown} error @param {{ label: string, run: () => void }} [action] */
function report(error, action) {
  if (error instanceof ApiError && error.status === 401) sessionEnded();
  else showError(error instanceof Error ? error.message : String(error), action);
}

/** The session ended. Unsaved text stays in the form until a new sign-in lets it save. */
function sessionEnded() {
  if (!state.dirty && !state.saving) {
    if (endWarning) return showError(endWarning, { label: 'Open the sign-in page', run: () => location.assign('/editor/') });
    // nothing to lose: the reload shows the sign-in page
    location.reload();
    return;
  }
  signedOut = true;
  showError('Your session ended. Your changes are still here, but not saved. Sign in again in a new tab, then come back to save them.', {
    label: 'Sign in in a new tab',
    run: () => {
      window.open('/editor/auth/login', '_blank', 'noopener');
      showError('After you sign in, come back to this tab: your changes save by themselves.', { label: 'Save now', run: () => void save().catch(() => {}) });
    },
  });
}

/** @param {string} title @param {string} text @param {string} confirmLabel @returns {Promise<boolean>} */
function confirmAction(title, text, confirmLabel) {
  const dialog = /** @type {HTMLDialogElement} */ (element('confirm'));
  if (dialog.open) return Promise.resolve(false);
  element('confirm-title').textContent = title;
  element('confirm-text').textContent = text;
  element('confirm-ok').textContent = confirmLabel;
  dialog.returnValue = '';
  dialog.showModal();
  return new Promise((resolve) => dialog.addEventListener('close', () => resolve(dialog.returnValue === 'ok'), { once: true }));
}

// theme: stored under the same key as the site's own switch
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
  paintBody();
  applyLock(draft);
  /** @type {HTMLDetailsElement} */ (element('details')).open = !fields.title || !fields.slug;
  markProblems([]);
}

/** The first submission fixes the slug and language. @param {{ path: string | null }} draft */
function applyLock(draft) {
  const locked = Boolean(draft.path);
  input('slug').readOnly = locked;
  for (const radio of form.querySelectorAll('input[name="lang"]')) /** @type {HTMLInputElement} */ (radio).disabled = locked;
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

/** Saves the form now, waiting for any save in flight. Throws when the save fails; the text stays in the form. */
async function save() {
  while (state.saving) await state.saving;
  const draft = state.draft;
  const view = state.view;
  if (!draft || !state.dirty) return;
  window.clearTimeout(state.saveTimer);
  state.dirty = false;
  setSaveState('Saving...');
  state.saving = (async () => {
    try {
      const result = await api(`/api/drafts/${draft.id}`, { method: 'PUT', body: { revision: draft.revision, fields: readForm() } });
      if (state.view !== view) return;
      state.draft = result.draft;
      applyLock(result.draft);
      setSaveState(state.dirty ? 'Unsaved changes' : 'Saved');
      if (signedOut) clearError();
      signedOut = false;
      state.previewStale = true;
      schedulePreview(1200);
    } catch (error) {
      if (state.view !== view) throw error;
      state.dirty = true;
      setSaveState('Not saved');
      if (error instanceof ApiError && error.data?.locked) {
        // the article was submitted from elsewhere: keep the text, put back the fixed slug and language
        const { slug, lang } = error.data.locked;
        input('slug').value = slug;
        for (const radio of form.querySelectorAll('input[name="lang"]')) /** @type {HTMLInputElement} */ (radio).checked = /** @type {HTMLInputElement} */ (radio).value === lang;
        applyLock({ path: 'fixed' });
        showError(`${error.message} They are restored; your other changes save next.`);
        state.saveTimer = window.setTimeout(saveQuietly, 0);
      } else if (error instanceof ApiError && error.status === 409 && error.data?.draft) {
        showError(error.message, {
          label: 'Discard mine and load the latest',
          run: () => {
            if (state.view !== view) return;
            state.dirty = false;
            state.draft = error.data.draft;
            fillForm(error.data.draft);
            setSaveState('Loaded the latest version');
            schedulePreview(0);
          },
        });
      } else {
        report(error);
      }
      throw error;
    } finally {
      state.saving = null;
    }
  })();
  await state.saving;
}

/** Saves the open draft before leaving it. Leaving with changes that cannot be saved needs the owner's choice. */
async function leaveDraft() {
  if (!state.draft) return true;
  try {
    while (state.dirty || state.saving) await save();
    return true;
  } catch {
    const leave = await confirmAction(
      'Leave without saving?',
      'The latest changes to this draft could not be saved. Stay to keep them, or leave and lose them.',
      'Leave and discard',
    );
    if (leave) {
      window.clearTimeout(state.saveTimer);
      state.dirty = false;
    }
    return leave;
  }
}

const saveQuietly = () => save().catch(() => {});

let titleSlug = '';
form.addEventListener('input', (event) => {
  if (!state.draft) return;
  const target = /** @type {HTMLInputElement} */ (event.target);
  // the slug follows the title until it is edited by hand or fixed by a submission
  if (target.id === 'title' && !state.draft.path) {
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
// back in this tab: save what is left, or tell at once that the session ended
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return;
  if (state.dirty) void saveQuietly();
  else api('/api/session').catch((error) => { if (error instanceof ApiError && error.status === 401) sessionEnded(); });
});
window.addEventListener('beforeunload', (event) => {
  if (state.dirty || state.saving) event.preventDefault();
});

// panes: one at a time on narrow screens, side by side on wide ones
const togglePreview = element('toggle-preview');
const previewVisible = () => wide.matches ? !workspace.classList.contains('preview-hidden') : workspace.dataset.show === 'preview';
togglePreview.addEventListener('click', () => {
  reading.capture?.();
  const hidden = workspace.classList.toggle('preview-hidden');
  togglePreview.textContent = hidden ? 'Show preview' : 'Hide preview';
  togglePreview.setAttribute('aria-expanded', String(!hidden));
  element(hidden ? 'save-state' : 'refresh-preview').after(togglePreview);
  togglePreview.focus();
  schedulePreview(0);
});
for (const button of document.querySelectorAll('.panes button')) {
  button.addEventListener('click', () => {
    const show = /** @type {HTMLElement} */ (button).dataset.show ?? 'write';
    reading.capture?.();
    workspace.dataset.show = show;
    for (const other of document.querySelectorAll('.panes button')) {
      other.setAttribute('aria-pressed', String(other === button));
    }
    schedulePreview(0);
  });
}
wide.addEventListener('change', () => schedulePreview(0));

/** @param {number} delay */
function schedulePreview(delay) {
  window.clearTimeout(state.previewTimer);
  if (!state.draft || !state.previewStale || !previewVisible()) return;
  state.previewTimer = window.setTimeout(renderPreview, delay);
}

/** @type {{ top: number, open?: boolean, capture?: () => void }} */
let reading = { top: 0 };

async function renderPreview() {
  const draft = state.draft;
  if (!draft || !previewVisible()) return;
  try {
    await save();
  } catch {
    return;
  }
  if (state.draft?.id !== draft.id || !previewVisible() || !state.previewStale) return;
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
  const doc = preview.contentDocument;
  if (!state.draft || !preview.src) return;
  if (doc && doc.URL.split('#')[0] !== preview.src) return;
  if (!doc?.querySelector('[data-article]')) {
    element('preview-state').textContent = doc?.title === 'Preview failed'
      ? 'The preview failed. The reason is shown below.'
      : 'The preview failed to load. Try refreshing it.';
    return;
  }
  if (!previewVisible()) {
    state.previewStale = true;
    return;
  }
  const details = doc.getElementById('article-contents')?.closest('details');
  const root = doc.scrollingElement;
  const position = reading;
  // a reader may already have scrolled or followed a link while images loaded
  if (!doc.location.hash) {
    if (details?.open && position.open !== undefined && !details.matches(':focus-within')) details.open = position.open;
    if (root && !root.scrollTop) root.scrollTop = position.top;
  }
  // a hidden frame can report zero at pagehide, including after a viewport change
  const capture = () => {
    if (position.capture !== capture || !previewVisible()) return;
    position.top = root?.scrollTop ?? 0;
    if (details) position.open = details.open;
  };
  position.capture = capture;
  capture();
  doc.addEventListener('scroll', capture);
  details?.addEventListener('toggle', capture);
  doc.defaultView?.addEventListener('pagehide', () => {
    capture();
    delete position.capture;
  }, { once: true });
  const version = new URL(doc.URL).searchParams.get('version');
  element('preview-state').textContent = `Preview of version ${version}`;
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
    case 'stale':
    case 'unverified': {
      const restart = 'choose Edit on the published article to start from the current version, and copy your changes there.';
      parts.push(status.state === 'stale'
        ? `${state.draft?.path} changed on main after this draft read it, so Publish would undo that change and is blocked. Your text stays here. `
        : `The editor cannot confirm which version of ${state.draft?.path} this draft last published, so Publish could undo a later change on main and is blocked. Your text stays here. `);
      parts.push(...(status.open ? ['Close ', pr(), ` on GitHub, then ${restart}`] : [`To go on, ${restart}`]));
      break;
    }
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
    item.className = run.status === 'completed' && !['neutral', 'skipped', 'success'].includes(run.conclusion ?? '') ? 'failed' : '';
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
  const view = state.view;
  if (!draft) return;
  try {
    const status = await api(`/api/drafts/${draft.id}/status`);
    if (state.view === view) showStatus(status);
  } catch (error) {
    if (state.view === view) report(error);
  }
}
element('refresh-status').addEventListener('click', refreshStatus);

element('publish').addEventListener('click', async () => {
  const button = /** @type {HTMLButtonElement} */ (element('publish'));
  const view = state.view;
  if (!state.draft) return;
  clearError();
  try {
    await save();
  } catch {
    return;
  }
  const draft = state.draft;
  if (state.view !== view || !draft) return;
  const confirmed = await confirmAction(
    'Publish this article?',
    `"${draft.fields.title || 'Untitled'}" goes to a pull request against main. GitHub merges it after the checks pass, and the site updates after the release.`,
    'Publish',
  );
  if (!confirmed || state.view !== view) return;
  button.disabled = true;
  element('publish-state').textContent = 'Submitting...';
  try {
    const status = await api(`/api/drafts/${draft.id}/publish`, { method: 'POST', body: { revision: draft.revision } });
    if (state.view !== view) return;
    showStatus(status);
    markProblems([]);
    const { draft: latest } = await api(`/api/drafts/${draft.id}`);
    if (state.view !== view || !state.draft) return;
    // publishing changes only the submission records: keep the content and version the form has now
    state.draft = { ...state.draft, path: latest.path, submission: latest.submission, published: latest.published };
    applyLock(state.draft);
  } catch (error) {
    if (state.view !== view) return;
    if (error instanceof ApiError && error.data?.problems) markProblems(error.data.problems);
    element('publish-state').textContent = '';
    report(error);
    if (!(error instanceof ApiError && error.status === 401)) refreshStatus();
  } finally {
    button.disabled = false;
  }
});

element('delete').addEventListener('click', async () => {
  const draft = state.draft;
  const view = state.view;
  if (!draft) return;
  const confirmed = await confirmAction('Delete this draft?', 'The private draft is removed. Published articles stay on the site.', 'Delete draft');
  if (!confirmed || state.view !== view || !state.draft) return;
  try {
    await api(`/api/drafts/${draft.id}`, { method: 'DELETE', body: { revision: state.draft.revision } });
    if (state.view !== view) return;
    state.draft = null;
    state.dirty = false;
    location.hash = '#/';
  } catch (error) {
    if (state.view === view) report(error);
  }
});

const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
// article dates are calendar days, as the site shows them
const dayFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeZone: 'UTC' });
const languageNames = { en: 'English', it: 'Italiano' };
const publishedLimit = 12;

const submitted = (/** @type {DraftSummary} */ { submission }) => submission?.state === 'open' && Boolean(submission.pr);

/**
 * A draft that edits a published article, or that was published itself. Any other draft can have a file too, from
 * its first submission: until that merges, an article in the same file is not a version of the draft.
 * @param {DraftSummary} draft
 */
const ofPublished = ({ editing, published }) => editing || published;

/** What a draft of a published article has that the site may not have, from the editor's own records. @param {DraftSummary} draft */
function changesOf(draft) {
  if (submitted(draft)) return `submitted in pull request #${draft.submission?.pr}${draft.changed ? ', with newer private changes' : ''}`;
  return draft.changed ? 'unpublished changes' : draft.changed === null ? 'possible unpublished changes' : 'no unpublished changes';
}

/** @param {DraftSummary[]} drafts @param {boolean} [more] whether other drafts still wait for the published articles */
function showDrafts(drafts, more = false) {
  element('list-empty').hidden = more || drafts.length > 0;
  element('drafts').replaceChildren(...drafts.map((draft) => {
    const item = document.createElement('li');
    const link = Object.assign(document.createElement('a'), { href: `#/drafts/${draft.id}` });
    const title = Object.assign(document.createElement('strong'), { textContent: draft.title || 'Untitled draft' });
    const state = submitted(draft) ? changesOf(draft) : draft.published ? `published, ${changesOf(draft)}`
      : draft.editing ? `edit of a published article, ${changesOf(draft)}` : 'private draft';
    const meta = Object.assign(document.createElement('span'), {
      textContent: `${languageNames[draft.lang]}, ${state}, edited ${dateFormat.format(new Date(draft.updatedAt))}`,
    });
    link.append(title, meta);
    item.append(link);
    return item;
  }));
}

/** The line of a published article for a private copy of it, with a link that opens that copy. @param {DraftSummary} draft @param {string} title */
function copyLine(draft, title) {
  const line = Object.assign(document.createElement('div'), { className: 'private-copy' });
  const changes = changesOf(draft);
  const edited = `edited ${dateFormat.format(new Date(draft.updatedAt))}`;
  const link = Object.assign(document.createElement('a'), { href: `#/drafts/${draft.id}`, className: 'quiet' });
  link.append('Resume', Object.assign(document.createElement('span'), { className: 'visually-hidden', textContent: ` ${title}, ${edited}` }));
  line.append(Object.assign(document.createElement('span'), { textContent: `${changes[0].toUpperCase()}${changes.slice(1)}, ${edited}` }), link);
  return line;
}

/**
 * The site's own list of published articles, which fails apart from the drafts. A draft of a published article
 * belongs to its row in the list, by file and language: the row tells what is not published yet, and nothing when
 * the draft has no changes. Only then does the draft leave the Drafts list, so each one stays within reach.
 * @param {number} view @param {DraftSummary[]} [drafts] none when the drafts did not load
 */
async function showPublished(view, drafts) {
  const status = element('published-state');
  const retry = element('published-retry');
  status.className = '';
  status.textContent = 'Loading the published articles...';
  retry.hidden = true;
  const more = element('published-more');
  more.hidden = true;
  element('published').replaceChildren();
  try {
    const { posts } = /** @type {{ posts: { title: string, date: string, lang: 'en' | 'it', url: string, source?: string, editable: boolean }[] }} */ (await api('/api/published'));
    if (state.view !== view) return;
    const count = (/** @type {string} */ lang) => posts.filter((post) => post.lang === lang).length;
    status.textContent = posts.length
      ? `${posts.length} on the site: ${count('en')} English, ${count('it')} Italiano.`
      : 'The site has no published articles yet.';
    const listed = new Set();
    const items = posts.map((post) => {
      const copies = (drafts ?? []).filter((draft) => ofPublished(draft) && draft.path === `content/posts/${post.source}` && draft.lang === post.lang);
      for (const { id } of copies) listed.add(id);
      const item = document.createElement('li');
      const link = Object.assign(document.createElement('a'), { href: post.url, rel: 'noreferrer', target: '_blank' });
      const title = Object.assign(document.createElement('strong'), { textContent: post.title, lang: post.lang });
      const meta = Object.assign(document.createElement('span'), {
        textContent: `${languageNames[post.lang]}, published ${dayFormat.format(new Date(`${post.date}T00:00:00Z`))}`,
      });
      const tab = Object.assign(document.createElement('span'), { className: 'visually-hidden', textContent: ' (opens in a new tab)' });
      link.append(title, meta, tab);
      item.className = 'published-item';
      item.append(link);
      if (post.editable && post.source) item.append(editButton(post.title, post.source, view));
      else if (post.source) item.append(Object.assign(document.createElement('span'), { className: 'not-editable', textContent: 'MDX: edit it on GitHub' }));
      item.append(...copies.filter((draft) => draft.changed !== false || submitted(draft)).map((draft) => copyLine(draft, post.title)));
      return item;
    });
    // a long list starts short, but a row with a private copy always shows: no other list has that copy
    const rest = items.slice(publishedLimit).filter((item) => !item.querySelector('.private-copy'));
    for (const item of rest) item.hidden = true;
    more.hidden = !rest.length;
    more.onclick = () => {
      for (const item of rest) item.hidden = false;
      more.hidden = true;
      rest[0].querySelector('a')?.focus();
    };
    element('published').replaceChildren(...items);
    if (drafts?.some(ofPublished)) showDrafts(drafts.filter(({ id }) => !listed.has(id)));
  } catch (error) {
    if (state.view !== view) return;
    if (error instanceof ApiError && error.status === 401) return sessionEnded();
    status.className = 'failed';
    status.textContent = `The published articles could not be loaded. ${error instanceof Error ? error.message : ''}`;
    retry.onclick = () => void showPublished(view, drafts);
    retry.hidden = false;
    if (drafts) showDrafts(drafts);
  }
}

/** Opens the published file in a private draft: a new one, or the one that already edits it. @param {string} title @param {string} source @param {number} view */
function editButton(title, source, view) {
  const button = Object.assign(document.createElement('button'), { type: 'button', className: 'quiet' });
  button.append('Edit', Object.assign(document.createElement('span'), { className: 'visually-hidden', textContent: ` ${title}` }));
  button.addEventListener('click', async () => {
    button.disabled = true;
    clearError();
    try {
      const { draft } = await api('/api/published/edit', { method: 'POST', body: { source } });
      if (state.view === view) location.hash = `#/drafts/${draft.id}`;
    } catch (error) {
      if (state.view !== view) return;
      report(error);
      element('error').scrollIntoView({ block: 'nearest' });
    } finally {
      button.disabled = false;
    }
  });
  return button;
}

/** @param {number} view */
async function showList(view) {
  element('list-view').hidden = false;
  document.title = 'Articles | Site editor';
  /** @type {DraftSummary[] | undefined} */
  let drafts;
  try {
    ({ drafts } = /** @type {{ drafts: DraftSummary[] }} */ (await api('/api/drafts')));
    if (state.view !== view) return;
    // a draft of a published article waits for the site's list, which may have its row
    showDrafts(drafts.filter((draft) => !ofPublished(draft)), drafts.some(ofPublished));
  } finally {
    if (state.view === view) void showPublished(view, drafts);
  }
}

/** @param {string} id @param {number} view */
async function showDraft(id, view) {
  const { draft } = await api(`/api/drafts/${encodeURIComponent(id)}`);
  if (state.view !== view) return;
  state.draft = draft;
  state.dirty = false;
  state.previewStale = true;
  titleSlug = slugify(draft.fields.title);
  fillForm(draft);
  element('preview-state').textContent = '';
  element('publish-state').textContent = '';
  element('checks').replaceChildren();
  setSaveState('Saved');
  const source = element('draft-source');
  source.hidden = !draft.source;
  source.textContent = draft.source ? `Edits the published file ${draft.source.path}. Changes stay private until you publish them.` : '';
  document.title = `${draft.fields.title || 'Untitled draft'} | Site editor`;
  element('draft-view').hidden = false;
  schedulePreview(0);
  refreshStatus();
}

/**
 * Opens the draft of a published article from the Edit link on its page of the site, which gives the
 * page's address. The draft then replaces this address in the history, so Back returns to the site.
 * @param {string} encoded the article's address on the site, URL-encoded @param {number} view
 */
async function editFromSite(encoded, view) {
  /** @type {string} */
  let path;
  try {
    path = decodeURIComponent(encoded);
  } catch {
    throw new Error('This Edit link is not valid. Open the article from the published list instead.');
  }
  const { draft } = await api('/api/published/edit', { method: 'POST', body: { path } });
  if (state.view === view) location.replace(`#/drafts/${draft.id}`);
}

let shownHash = '';
async function route() {
  const target = location.hash;
  if (!(await leaveDraft())) {
    // the owner stays with the unsaved text
    history.replaceState(null, '', shownHash || '#/');
    return;
  }
  if (location.hash !== target) return;
  shownHash = target;
  clearError();
  window.clearTimeout(state.statusTimer);
  const view = ++state.view;
  state.draft = null;
  window.clearTimeout(state.previewTimer);
  reading = { top: 0 };
  preview.removeAttribute('src');
  element('draft-view').hidden = true;
  element('list-view').hidden = true;
  const match = /^#\/drafts\/([0-9a-f]{16})$/.exec(target);
  const edit = /^#\/edit\?path=([^&#]*)$/.exec(target);
  try {
    if (match) await showDraft(match[1], view);
    else if (edit) await editFromSite(edit[1], view);
    else await showList(view);
  } catch (error) {
    if (state.view === view) report(error, { label: 'Back to articles', run: () => { location.hash = '#/'; } });
  }
}
window.addEventListener('hashchange', route);

element('new-draft').addEventListener('click', async () => {
  try {
    const { draft } = await api('/api/drafts', { method: 'POST' });
    location.hash = `#/drafts/${draft.id}`;
  } catch (error) {
    report(error);
  }
});

element('site-link').addEventListener('click', async (event) => {
  // a new tab or window keeps this one, with its draft
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  const { href } = /** @type {HTMLAnchorElement} */ (element('site-link'));
  if (await leaveDraft()) location.assign(href);
});

element('sign-out').addEventListener('click', async () => {
  if (!(await leaveDraft())) return;
  const signInPage = () => location.assign('/editor/');
  try {
    await api('/auth/logout', { method: 'POST' });
  } catch (error) {
    // the editor could not make the sign-out last, or did not answer
    if (error instanceof ApiError && error.status >= 500) return report(error, { label: 'Open the sign-in page', run: signInPage });
  }
  signInPage();
});

api('/api/session').then(({ login }) => {
  const account = element('account');
  account.textContent = login;
  // a long name is cut short on screen; the full one stays in the page and shows on hover
  account.title = login;
}, () => {});
route();
