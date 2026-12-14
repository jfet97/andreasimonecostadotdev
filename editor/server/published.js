import { HttpError } from './http.js';

/** @typedef {{ title: string, date: string, lang: 'en' | 'it', url: string }} PublishedArticle */

// the index the site build writes from its published articles
const indexPath = '/posts.json';
const maxBytes = 512 * 1024;
const maxArticles = 5000;
const articlePath = /^\/(?:it\/)?posts\/[^/?#\s]+\/$/;
const datePattern = /^\d{4}-\d{2}-\d{2}$/;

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
 * the fixed index on the configured origin is read, and every link must stay on that origin.
 * @param {string} siteOrigin @returns {Promise<PublishedArticle[]>}
 */
export async function publishedArticles(siteOrigin) {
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
      && typeof post.path === 'string' && articlePath.test(post.path);
    if (!valid) throw new HttpError(502, 'The site\'s article list is not valid.');
    const url = new URL(post.path, siteOrigin);
    return { title: post.title, date: post.date, lang: post.lang, url: url.href };
  }).sort((a, b) => b.date.localeCompare(a.date) || a.title.localeCompare(b.title));
}
