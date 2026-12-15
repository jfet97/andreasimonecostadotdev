import { readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createEditor } from '../server/app.js';
import { loadConfig } from '../server/config.js';
import { startGitHub } from './github-stub.js';

export const owner = { id: 4242, login: 'owner' };
export const other = { id: 999, login: 'mallory' };
const repository = 'site-owner/site';
const clientId = 'Iv1.test';
const clientSecret = 'test-client-secret';

/** Two published articles of the repository, with their historical file names. */
export const legacy = {
  en: 'What the heck is a homomorphic mapped type?.en.md',
  it: 'Che diamine è un mapped type omomorfo?.it.md',
};
/** @param {string} name a file in the repository's content/posts */
export const legacyFile = (name) => readFileSync(join(fileURLToPath(new URL('../../content/posts/', import.meta.url)), name), 'utf8');

/** The public site's article index, as the site build writes it. */
export const publishedIndex = {
  posts: [
    { title: 'Che diamine è un mapped type omomorfo?', date: '2023-09-14', lang: 'it', path: '/it/posts/che-diamine-%C3%A8-un-mapped-type-omomorfo/', source: legacy.it },
    { title: 'Un articolo <b>in MDX</b>', date: '2025-01-15', lang: 'it', path: '/it/posts/un-articolo-mdx/', source: 'Un articolo MDX.it.mdx' },
    { title: 'What the heck is a homomorphic mapped type?', date: '2023-12-28', lang: 'en', path: '/posts/what-the-heck-is-a-homomorphic-mapped-type/', source: legacy.en },
  ],
};

/**
 * A stand-in for the public site. It serves the article index unless a test sets its own handler.
 * @returns {Promise<{ url: string, requests: string[], handler: ((req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => void) | null, close(): Promise<void> }>}
 */
async function startSite() {
  const server = createServer((req, res) => {
    site.requests.push(`${req.method} ${req.url}`);
    if (site.handler) return site.handler(req, res);
    if (req.url !== '/posts.json') return void res.writeHead(404).end();
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(publishedIndex));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
  const site = {
    url: `http://127.0.0.1:${/** @type {import('node:net').AddressInfo} */ (server.address()).port}`,
    /** @type {string[]} */
    requests: [],
    /** @type {((req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => void) | null} */
    handler: null,
    close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(() => resolve(undefined)); }),
  };
  return site;
}

/**
 * Starts a fake GitHub and the editor on loopback ports, with private folders under the system temp folder.
 * A test that serves the editor and the site on public origins of its own gives them here.
 * @param {{ origin?: string, siteOrigin?: string }} [origins]
 */
export async function startEditor(origins = {}) {
  const folder = await mkdtemp(join(tmpdir(), 'site-editor-test-'));
  const secretFile = join(folder, 'client-secret');
  await writeFile(secretFile, `${clientSecret}\n`, { mode: 0o600 });
  const github = await startGitHub({ clientId, clientSecret, repository, users: { owner, other } });
  // the base branch also has the published Markdown articles of the index
  github.push('main', Object.fromEntries(Object.values(legacy).map((name) => [`content/posts/${name}`, legacyFile(name)])));
  const site = await startSite();

  /** @type {(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => void} */
  let handler = (_req, res) => void res.end();
  const server = createServer((req, res) => handler(req, res));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
  const address = `http://127.0.0.1:${/** @type {import('node:net').AddressInfo} */ (server.address()).port}`;
  const origin = origins.origin ?? address;
  const env = {
    EDITOR_PUBLIC_ORIGIN: origin,
    EDITOR_OWNER_ID: String(owner.id),
    EDITOR_GITHUB_CLIENT_ID: clientId,
    EDITOR_GITHUB_CLIENT_SECRET_FILE: secretFile,
    EDITOR_REPOSITORY: repository,
    EDITOR_DATA_DIR: join(folder, 'data'),
    EDITOR_TMP_DIR: join(folder, 'tmp'),
    EDITOR_GITHUB_URL: github.url,
    EDITOR_GITHUB_API_URL: github.url,
    EDITOR_SITE_ORIGIN: origins.siteOrigin ?? site.url,
  };
  /** @param {Partial<typeof env>} [changes] other settings for this start only */
  const start = async (changes = {}) => { handler = await createEditor(loadConfig({ ...env, ...changes })); };
  await start();

  return {
    origin,
    /** where the editor listens */
    address,
    github,
    site,
    folder,
    /** a new editor process on the same data folder: drafts and sessions stay, sign-ins in progress do not */
    restart: start,
    client: () => new Client(origin, github.url),
    async close() {
      await new Promise((resolve) => server.close(() => resolve(undefined)));
      await github.close();
      await site.close();
      await rm(folder, { recursive: true, force: true });
    },
  };
}

/**
 * An HTTP request with exactly the given headers. Node's fetch adds its own Fetch Metadata headers.
 * @param {URL} url @param {{ method: string, headers: Record<string, string>, body?: string }} options
 * @returns {Promise<{ status: number, headers: Headers, text(): Promise<string>, json(): Promise<any> }>}
 */
function send(url, { method, headers, body }) {
  return new Promise((resolve, reject) => {
    const length = body === undefined ? {} : { 'Content-Length': String(Buffer.byteLength(body)) };
    const req = request(url, { method, headers: { ...headers, ...length } }, (res) => {
      const chunks = /** @type {Buffer[]} */ ([]);
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        const received = new Headers();
        for (const [name, value] of Object.entries(res.headers)) {
          for (const item of Array.isArray(value) ? value : value === undefined ? [] : [value]) received.append(name, item);
        }
        resolve({ status: res.statusCode ?? 0, headers: received, text: async () => text, json: async () => JSON.parse(text) });
      });
    });
    req.on('error', reject);
    req.end(body);
  });
}

/** A browser stand-in: keeps cookies and sends the Origin and Fetch Metadata headers a same-origin page sends. */
export class Client {
  /** @type {Map<string, string>} */
  jar = new Map();

  /** @param {string} origin @param {string} githubUrl */
  constructor(origin, githubUrl) {
    this.origin = origin;
    this.githubUrl = githubUrl;
  }

  /**
   * @param {string} path
   * @param {{ method?: string, body?: unknown, headers?: Record<string, string>, site?: string | null }} [options]
   * a URLSearchParams body is sent as a form, any other as JSON
   */
  async fetch(path, { method = 'GET', body, headers = {}, site = 'same-origin' } = {}) {
    const response = await send(new URL(path, this.origin), {
      method,
      headers: {
        ...(this.jar.size ? { Cookie: [...this.jar].map(([name, value]) => `${name}=${value}`).join('; ') } : {}),
        ...(site ? { 'Sec-Fetch-Site': site } : {}),
        ...(method === 'GET' ? {} : { Origin: this.origin }),
        ...(body === undefined ? {} : { 'Content-Type': body instanceof URLSearchParams ? 'application/x-www-form-urlencoded' : 'application/json' }),
        ...headers,
      },
      body: body === undefined ? undefined : body instanceof URLSearchParams ? String(body) : JSON.stringify(body),
    });
    for (const line of response.headers.getSetCookie()) {
      const [pair] = line.split(';');
      const index = pair.indexOf('=');
      const name = pair.slice(0, index);
      const value = pair.slice(index + 1);
      if (/max-age=0/i.test(line)) this.jar.delete(name);
      else this.jar.set(name, value);
    }
    return response;
  }

  /** @param {string} path @param {Parameters<Client['fetch']>[1]} [options] */
  async json(path, options) {
    const response = await this.fetch(path, options);
    return { status: response.status, data: await response.json() };
  }

  /**
   * Runs the sign-in as a browser would: editor, GitHub's consent page, then the callback.
   * @param {string} login account the fake GitHub signs in
   */
  async signIn(login) {
    const start = await this.fetch('/editor/auth/login', { site: 'none', headers: { 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document' } });
    const authorize = new URL(/** @type {string} */ (start.headers.get('location')));
    authorize.searchParams.set('as', login);
    const consent = await fetch(authorize, { redirect: 'manual' });
    const callback = new URL(/** @type {string} */ (consent.headers.get('location')));
    return this.fetch(callback.pathname + callback.search, {
      site: 'cross-site', headers: { 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document' },
    });
  }
}

/** @returns {import('../server/article.js').Fields} */
export const article = (overrides = {}) => ({
  title: 'Folding "lists" safely',
  description: 'A short note.',
  lang: 'en',
  slug: 'folding-lists-safely',
  date: '2026-12-14',
  translation: '',
  series: [],
  categories: ['typescript'],
  tags: ['folds', 'types'],
  body: '## Introduction\n\nSome text.\n\n```ts\nconst sum = [1, 2].reduce((a, b) => a + b, 0);\n```\n',
  ...overrides,
});
