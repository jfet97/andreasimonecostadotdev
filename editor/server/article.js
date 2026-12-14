import { HttpError } from './http.js';

/**
 * @typedef {object} Fields
 * @property {string} title
 * @property {string} description
 * @property {'en' | 'it'} lang
 * @property {string} slug
 * @property {string} date YYYY-MM-DD
 * @property {string} translation
 * @property {string[]} series
 * @property {string[]} categories
 * @property {string[]} tags
 * @property {string} body Markdown
 */

// the same slug rule as the site's content schema
export const slugPattern = /^[\p{L}\p{N}-]+$/u;
const limits = { title: 200, description: 400, slug: 100, translation: 100, item: 60, items: 20, body: 400_000 };
const control = /[\p{Cc}\u2028\u2029]/u;

/** @returns {Fields} */
export const emptyFields = (date = new Date().toISOString().slice(0, 10)) => ({
  title: '', description: '', lang: 'en', slug: '', date, translation: '', series: [], categories: [], tags: [], body: '',
});

/**
 * Checks types and sizes, so an incomplete draft can still be saved.
 * @param {unknown} input
 * @returns {Fields}
 */
export function normalizeFields(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new HttpError(400, 'Send the article fields.');
  const value = /** @type {Record<string, unknown>} */ (input);
  /** @param {string} name @param {number} max */
  const line = (name, max) => {
    const text = value[name] ?? '';
    if (typeof text !== 'string') throw new HttpError(400, `${name} must be text.`);
    const normalized = text.normalize('NFC').trim();
    if (normalized.length > max) throw new HttpError(400, `${name} is longer than ${max} characters.`);
    if (control.test(normalized)) throw new HttpError(400, `${name} must be a single line.`);
    return normalized;
  };
  /** @param {string} name */
  const list = (name) => {
    const items = value[name] ?? [];
    if (!Array.isArray(items) || items.length > limits.items) throw new HttpError(400, `${name} must be a list of at most ${limits.items} items.`);
    return [...new Set(items.map((item, index) => {
      if (typeof item !== 'string') throw new HttpError(400, `${name} must contain text.`);
      const text = item.normalize('NFC').trim();
      if (!text || text.length > limits.item || control.test(text)) throw new HttpError(400, `${name} item ${index + 1} is not valid.`);
      return text;
    }))];
  };
  const body = value.body ?? '';
  if (typeof body !== 'string') throw new HttpError(400, 'body must be text.');
  if (body.length > limits.body) throw new HttpError(400, `The article is longer than ${limits.body} characters.`);
  const lang = value.lang ?? 'en';
  if (lang !== 'en' && lang !== 'it') throw new HttpError(400, 'lang must be en or it.');

  return {
    title: line('title', limits.title),
    description: line('description', limits.description),
    lang,
    slug: line('slug', limits.slug),
    date: line('date', 10),
    translation: line('translation', limits.translation),
    series: list('series'),
    categories: list('categories'),
    tags: list('tags'),
    body: body.replace(/\r\n?/g, '\n'),
  };
}

/**
 * What must be fixed before the article can be previewed or published.
 * @param {Fields} fields
 */
export function problems(fields) {
  /** @type {{ field: string, message: string }[]} */
  const found = [];
  if (!fields.title) found.push({ field: 'title', message: 'Add a title.' });
  if (!slugPattern.test(fields.slug)) found.push({ field: 'slug', message: 'Use only letters, digits and hyphens in the slug.' });
  const date = /^\d{4}-\d{2}-\d{2}$/.test(fields.date) ? new Date(`${fields.date}T00:00:00Z`) : undefined;
  if (!date || Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== fields.date) {
    found.push({ field: 'date', message: 'Use a valid date.' });
  }
  if (fields.translation && !slugPattern.test(fields.translation)) {
    found.push({ field: 'translation', message: 'Use only letters, digits and hyphens in the translation key.' });
  }
  if (!fields.body.trim()) found.push({ field: 'body', message: 'Write the article text.' });
  return found;
}

/** The repository file of the article. @param {Fields} fields */
export const articlePath = (fields) => `content/posts/${fields.slug}.${fields.lang}.md`;

/**
 * The Markdown file that the preview renders and Publish commits.
 * Values are JSON strings and arrays, which YAML reads as they are.
 * @param {Fields} fields
 */
export function articleFile(fields) {
  /** @type {[string, string | string[]][]} */
  const entries = [
    ['title', fields.title],
    ['description', fields.description],
    ['date', fields.date],
    ['lang', fields.lang],
    ['slug', fields.slug],
    ['translation', fields.translation],
    ['categories', fields.categories],
    ['series', fields.series],
    ['tags', fields.tags],
  ];
  const frontmatter = entries
    .filter(([, value]) => value.length > 0)
    .map(([key, value]) => `${key}: ${JSON.stringify(value)}`);
  const body = fields.body.trim();
  return {
    path: articlePath(fields),
    content: `---\n${frontmatter.join('\n')}\n---\n\n${body}\n`,
  };
}

/**
 * @typedef {object} ArticleSource an article file read for editing
 * @property {string[]} lines the front matter lines
 * @property {Map<string, number>} keys the line of each key
 * @property {string} lead the blank lines between the front matter and the text
 * @property {string} body the text as written
 * @property {Fields} fields the details and text, as the form shows them
 * @property {string} slug the slug exactly as written, which sets the address
 * @property {boolean} published neither a draft nor unpublished
 */

// the details the form edits; every other key of a published file is kept as it is
const editable = /** @type {const} */ (['title', 'description', 'date', 'lang', 'slug', 'translation', 'categories', 'series', 'tags']);
const keyLine = /^([A-Za-z][\w-]*): +(.*?) *$/;
const day = /^\d{4}-\d{2}-\d{2}$/;
const plainWord = /^\p{L}[\p{L}\p{N}-]*$/u;
// words that YAML reads as something other than text
const yamlWords = /^(?:true|false|null|yes|no|on|off|y|n)$/i;

/** @param {string} reason */
const unsafe = (reason) => new HttpError(422, `The editor cannot change this article safely: ${reason} Edit it on GitHub instead.`);

/**
 * One value in the plain part of YAML that the site's articles use: a JSON string, a JSON list of
 * strings, true, false, a day or a single word. YAML reads each of these exactly as JSON does.
 * @param {string} key @param {string} text
 */
function readValue(key, text) {
  if (text === 'true' || text === 'false') return text === 'true';
  if (text.startsWith('"') || text.startsWith('[')) {
    try {
      const value = JSON.parse(text);
      if (typeof value === 'string' || (Array.isArray(value) && value.every((item) => typeof item === 'string'))) return value;
    } catch { /* refused below */ }
  } else if (key === 'date' ? day.test(text) : plainWord.test(text) && !yamlWords.test(text)) {
    return text;
  }
  throw unsafe(`the value of ${key} is not plain text, a list of texts, true or false.`);
}

/**
 * Reads a published article file. Its front matter must have one "key: value" pair per line in the plain
 * part of YAML above; anything else is refused rather than guessed.
 * @param {string} content @returns {ArticleSource}
 */
export function readArticle(content) {
  const match = /^---\n([\s\S]*?)\n---\n/.exec(content);
  if (!match) throw unsafe('it does not start with front matter.');
  const lines = match[1].split('\n');
  /** @type {Map<string, number>} */
  const keys = new Map();
  /** @type {Map<string, unknown>} */
  const values = new Map();
  lines.forEach((line, index) => {
    if (line === '' || line.startsWith('#')) return;
    const entry = keyLine.exec(line);
    if (!entry || !entry[2]) throw unsafe(`line ${index + 2} is not one "key: value" pair.`);
    const [, key, text] = entry;
    if (keys.has(key)) throw unsafe(`${key} is set twice.`);
    keys.set(key, index);
    values.set(key, readValue(key, text));
  });
  /** @param {string} key */
  const text = (key) => {
    const value = values.get(key) ?? '';
    if (typeof value !== 'string') throw unsafe(`${key} is not text.`);
    return value;
  };
  /** @param {string} key */
  const list = (key) => {
    const value = values.get(key) ?? [];
    if (!Array.isArray(value)) throw unsafe(`${key} is not a list.`);
    return value;
  };
  const lang = values.get('lang');
  if (lang !== 'en' && lang !== 'it') throw unsafe('its language is not en or it.');
  if (!day.test(text('date'))) throw unsafe('its date is not a single day.');
  const rest = content.slice(match[0].length);
  const lead = /^\n*/.exec(rest)?.[0] ?? '';
  const body = rest.slice(lead.length);
  /** @type {Fields} */
  let fields;
  try {
    fields = normalizeFields({
      title: text('title'), description: text('description'), lang, slug: text('slug'), date: text('date'),
      translation: text('translation'), series: list('series'), categories: list('categories'), tags: list('tags'), body,
    });
  } catch (error) {
    if (error instanceof HttpError) throw unsafe(error.message);
    throw error;
  }
  const published = values.get('draft') !== true && values.get('published') !== false;
  return { lines, keys, lead, body, fields, slug: text('slug'), published };
}

const keyOf = (/** @type {string} */ line) => keyLine.exec(line)?.[1] ?? '';
const same = (/** @type {unknown} */ a, /** @type {unknown} */ b) => JSON.stringify(a) === JSON.stringify(b);

/**
 * The published file with the owner's changes. A changed detail replaces its own line, a new one goes at
 * the end of the front matter, and a cleared one is removed. Every other line, and the text when it did not
 * change, stays exactly as it was. The result is read back to prove that nothing else changed.
 * @param {string} content @param {Fields} fields
 */
export function updateArticle(content, fields) {
  const base = readArticle(content);
  if (fields.slug !== base.fields.slug || fields.lang !== base.fields.lang) {
    throw new HttpError(409, 'The slug and language of a published article are fixed.');
  }
  /** @type {(string | null)[]} */
  const lines = [...base.lines];
  const added = [];
  for (const key of editable) {
    if (same(fields[key], base.fields[key])) continue;
    const line = fields[key].length ? `${key}: ${JSON.stringify(fields[key])}` : null;
    const at = base.keys.get(key);
    if (at !== undefined) lines[at] = line;
    else if (line) added.push(line);
  }
  const body = fields.body === base.fields.body ? base.body : fields.body;
  const updated = `---\n${[...lines.filter((line) => line !== null), ...added].join('\n')}\n---\n${base.lead}${body}`;

  const check = readArticle(updated);
  const kept = (/** @type {ArticleSource} */ article) => article.lines.filter((line) => !editable.some((key) => key === keyOf(line))).join('\n');
  const exact = editable.every((key) => same(check.fields[key], fields[key]))
    // blank lines at the start of the text read back as part of the lead, so compare everything after the front matter
    && check.lead + check.fields.body === base.lead + fields.body;
  if (!exact || kept(check) !== kept(base)) throw unsafe('the changed details could not be written back exactly.');
  return updated;
}

/**
 * The file that the preview renders and Publish commits: the published file with the draft's changes,
 * or a new article file.
 * @param {{ fields: Fields, source?: { path: string, content: string } | null }} draft
 */
export const draftFile = (draft) => draft.source
  ? { path: draft.source.path, content: updateArticle(draft.source.content, draft.fields) }
  : articleFile(draft.fields);
