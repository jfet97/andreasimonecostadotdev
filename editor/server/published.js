import { HttpError } from './http.js';

/**
 * @typedef {{ title: string, date: string, lang: 'en' | 'it', url: string, source?: string, editable: boolean }} PublishedArticle
 * @typedef {{ title: string, date: string, lang: 'en' | 'it', path: string, source?: string }} IndexEntry
 */

// the index the site build writes from its published articles
const indexPath = '/posts.json';
const maxBytes = 512 * 1024;
const maxArticles = 5000;
const articlePath = /^\/(?:it\/)?posts\/[^/?#\s]+\/$/;
const datePattern = /^\d{4}-\d{2}-\d{2}$/;
// a file name in content/posts, as the site's collection names its entries: no folder, no hidden file
const sourcePattern = /^(?!\.)[^/\\\p{Cc}]{1,200}\.mdx?$/u;

/** @param {Response} response @returns {Promise<string>} */
async function readLimited(response) {
  if (Number(response.headers.get('content-length')) > maxBytes) throw new HttpError(502, 'The site\'s article list is too large.');
  const chunks = [];
  let size = 0;
  for await (const chunk of /** @type {AsyncIterable<Uint8Array>} */ (response.body ?? [])) {
    size += chunk.byteLength;
    if (size > maxBytes) throw new HttpError(502, 'The site\'s article list is too large.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * Reads the published articles from the site itself, so the list matches what readers see. Only
 * the fixed index on the configured origin is read, and every entry is checked.
 * @param {string} siteOrigin @returns {Promise<IndexEntry[]>}
 */
async function readIndex(siteOrigin) {
  /** @type {unknown} */
  let data;
  try {
    const response = await fetch(new URL(indexPath, siteOrigin), {
      headers: { Accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new HttpError(502, `The site answered HTTP ${response.status} for its article list.`);
    data = JSON.parse(await readLimited(response));
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(502, error instanceof SyntaxError ? 'The site\'s article list is not valid JSON.' : 'The site did not answer. Try again.');
  }

  const posts = /** @type {{ posts?: unknown }} */ (data)?.posts;
  if (!Array.isArray(posts) || posts.length > maxArticles) throw new HttpError(502, 'The site\'s article list is not valid.');
  return posts.map((/** @type {any} */ post) => {
    const valid = post && typeof post.title === 'string' && post.title.length <= 500
      && typeof post.date === 'string' && datePattern.test(post.date)
      && (post.lang === 'en' || post.lang === 'it')
      && typeof post.path === 'string' && articlePath.test(post.path)
      && (post.source === undefined || (typeof post.source === 'string' && sourcePattern.test(post.source)));
    if (!valid) throw new HttpError(502, 'The site\'s article list is not valid.');
    return { title: post.title, date: post.date, lang: post.lang, path: post.path, source: post.source };
  });
}

/**
 * The published articles, newest first, with links that stay on the site's origin. Markdown articles
 * can be edited; MDX articles, and entries from an index without file names, can only be opened.
 * @param {string} siteOrigin @returns {Promise<PublishedArticle[]>}
 */
export async function publishedArticles(siteOrigin) {
  return (await readIndex(siteOrigin)).map(({ title, date, lang, path, source }) => ({
    title, date, lang, url: new URL(path, siteOrigin).href, source, editable: Boolean(source?.endsWith('.md')),
  })).sort((a, b) => b.date.localeCompare(a.date) || a.title.localeCompare(b.title));
}

/**
 * The published Markdown article with this file name, as the site lists it now. Only a file that the
 * site publishes can be opened for editing, and only in content/posts.
 * @param {string} siteOrigin @param {unknown} source
 * @returns {Promise<IndexEntry & { file: string }>}
 */
export async function publishedSource(siteOrigin, source) {
  if (typeof source !== 'string' || !sourcePattern.test(source)) throw new HttpError(400, 'Choose an article from the published list.');
  if (!source.endsWith('.md')) throw new HttpError(422, 'MDX articles cannot be edited here. Edit the file on GitHub.');
  const entry = (await readIndex(siteOrigin)).find((post) => post.source === source);
  if (!entry) throw new HttpError(404, 'The site does not list this article as published. Reload the list.');
  return { ...entry, file: `content/posts/${source}` };
}

/**
 * The published article at this address on the site, such as /it/posts/some-slug/, as the site lists it now.
 * The site's own index gives its file name, which must be a Markdown file in content/posts.
 * @param {string} siteOrigin @param {unknown} path
 * @returns {Promise<IndexEntry & { file: string }>}
 */
export async function publishedPage(siteOrigin, path) {
  if (typeof path !== 'string' || path.length > 300 || !articlePath.test(path)) throw new HttpError(400, 'Open an article page of the site.');
  const entry = (await readIndex(siteOrigin)).find((post) => post.path === path);
  if (!entry) throw new HttpError(404, 'The site does not list this article as published. Reload the list.');
  if (!entry.source) throw new HttpError(422, 'The site does not give the file of this article yet. Try again after the site updates.');
  return publishedSource(siteOrigin, entry.source);
}
