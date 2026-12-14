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
