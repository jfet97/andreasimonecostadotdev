import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { basename, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

/*
 * The child runs in the preview project and builds into a folder inside it. Astro then keeps its server
 * chunks in that folder, where they resolve the site's packages, and moves files without crossing disks.
 */
const project = fileURLToPath(new URL('../preview/', import.meta.url));
const builds = join(project, '.astro', 'builds');
const script = join(project, 'build.js');
const timeout = 120_000;
const maxLog = 32 * 1024;
const cached = 16;
const keptDiagrams = 500;

export class PreviewError extends Error {}

/** @param {string} dir @returns {Promise<string[]>} */
async function pages(dir) {
  const found = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory() && entry.name !== '_astro') found.push(...await pages(path));
    else if (entry.name === 'index.html') found.push(path);
  }
  return found;
}

/**
 * The preview child's whole environment: where to find programs and the browser, and its own folders.
 * Nothing else from the editor's environment is passed on.
 * @param {NodeJS.ProcessEnv} env @param {{ work: string, input: string, output: string, cache: string }} folders
 * @returns {NodeJS.ProcessEnv}
 */
export function childEnv(env, { work, input, output, cache }) {
  return {
    PATH: env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
    HOME: env.HOME ?? work,
    TMPDIR: work,
    NODE_ENV: 'production',
    ASTRO_TELEMETRY_DISABLED: '1',
    ...(env.PLAYWRIGHT_BROWSERS_PATH ? { PLAYWRIGHT_BROWSERS_PATH: env.PLAYWRIGHT_BROWSERS_PATH } : {}),
    EDITOR_PREVIEW_INPUT: input,
    EDITOR_PREVIEW_OUTPUT: output,
    EDITOR_PREVIEW_CACHE: cache,
  };
}

/**
 * Keeps the build's own error message without stack traces, and points at the line of the article text.
 * @param {string} log @param {string} content the article file
 */
export function explain(log, content) {
  const header = content.slice(0, content.indexOf('\n---\n') + 5).split('\n').length;
  const lines = [];
  for (const line of log.replace(/\u001b\[[\d;]*m/g, '').split('\n')) {
    if (/^\s+at |^file:\/\/|^Node\.js v/.test(line)) break;
    lines.push(line.replace(/^\d\d:\d\d:\d\d \[ERROR\] (\[[\w-]+\] )?/, ''));
  }
  return lines.join('\n').trim()
    .replace(/Error rendering post\.md: /g, '')
    .replace(/\S*input\/post\.md:(\d+)/g, (_, line) => `the article text, line ${Number(line) - header}`)
    .replace(/\S*input\/post\.md/g, 'the article');
}

/**
 * The site's images, such as covers and images in the text, are served by the public site, not by the editor.
 * A root-relative src or srcset of an img or source tag in the rendered page gets the site's origin, so the
 * preview loads them from there. The preview's own built files and every other URL stay as they are, and
 * the article file does not change.
 * @param {string} html @param {string} siteOrigin
 */
export function siteImages(html, siteOrigin) {
  const absolute = (/** @type {string} */ url) => url.startsWith('/') && !url.startsWith('//') && !url.startsWith('/editor/preview/_astro/')
    ? `${siteOrigin}${url}` : url;
  // each srcset candidate is a URL, which ends at a space or at commas before one, then its descriptors up to a comma
  const candidates = (/** @type {string} */ value) => value.replace(/(^|,)(\s*)([^\s,]+(?:,+[^\s,]+)*)/g,
    (/** @type {string} */ _, /** @type {string} */ comma, /** @type {string} */ space, /** @type {string} */ url) => `${comma}${space}${absolute(url)}`);
  return html.replace(/<(?:img|source)\b(?:[^>"']|"[^"]*"|'[^']*')*>/gi, (tag) => tag.replace(
    // one whole attribute at a time, so text inside another attribute's value is never taken for an attribute
    /(\s+)([^\s"'>/=]+)(?:(\s*=\s*)(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g,
    (attribute, space, name, equals, double, single, bare) => {
      const value = double ?? single ?? bare;
      const kind = name.toLowerCase();
      if (value === undefined || (kind !== 'src' && kind !== 'srcset')) return attribute;
      const quote = double !== undefined ? '"' : single !== undefined ? "'" : '';
      return `${space}${name}${equals}${quote}${kind === 'src' ? absolute(value) : candidates(value)}${quote}`;
    },
  ));
}

/**
 * Renders an article file with the site's Astro build in a child process.
 * The child gets only the Markdown file and a minimal environment: no tokens, secrets or sessions.
 * Builds run one at a time; results are cached by content.
 */
export class Previewer {
  /** @type {Map<string, string>} */
  #html = new Map();
  /** @type {Promise<unknown>} */
  #queue = Promise.resolve();

  /** @param {string} tmpDir */
  constructor(tmpDir) {
    this.root = join(tmpDir, 'preview');
    this.assets = join(this.root, 'assets');
    this.cache = join(this.root, 'cache');
  }

  async init() {
    await rm(this.root, { recursive: true, force: true });
    await mkdir(this.assets, { recursive: true, mode: 0o700 });
  }

  /**
   * @param {string} content
   * @param {AbortSignal} [signal] a preview that nobody waits for any more is not built
   * @returns {Promise<string>}
   */
  render(content, signal) {
    const key = createHash('sha256').update(content).digest('hex');
    const task = this.#queue.then(async () => {
      const hit = this.#html.get(key);
      if (hit !== undefined) return hit;
      signal?.throwIfAborted();
      const html = await this.#build(content);
      this.#html.set(key, html);
      if (this.#html.size > cached) this.#html.delete(this.#html.keys().next().value ?? '');
      return html;
    });
    this.#queue = task.catch(() => {});
    return task;
  }

  /** @param {string} content */
  async #build(content) {
    await mkdir(builds, { recursive: true, mode: 0o700 });
    // the diagrams of past previews stay until the editor restarts, unless they become too many
    const diagrams = join(this.cache, 'mermaid');
    if ((await readdir(diagrams).catch(() => [])).length > keptDiagrams) await rm(diagrams, { recursive: true, force: true });
    const work = await mkdtemp(join(builds, 'build-'));
    const input = join(work, 'input');
    const output = join(work, 'output');
    try {
      await mkdir(input);
      await writeFile(join(input, 'post.md'), content);
      const log = await this.#run(childEnv(process.env, { work, input, output, cache: this.cache }))
        .catch((/** @type {unknown} */ error) => {
          throw error instanceof PreviewError ? new PreviewError(explain(error.message, content)) : error;
        });
      const [page, ...extra] = await pages(output).catch(() => []);
      if (!page || extra.length) throw new PreviewError(log || 'The preview build produced no article page.');
      const built = join(output, '_astro');
      for (const name of await readdir(built).catch(() => [])) {
        await copyFile(join(built, name), join(this.assets, name));
      }
      return await readFile(page, 'utf8');
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  }

  /** @param {NodeJS.ProcessEnv} env @returns {Promise<string>} */
  #run(env) {
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [script], { cwd: project, env, stdio: ['ignore', 'pipe', 'pipe'], timeout, killSignal: 'SIGKILL' });
      let log = '';
      /** @param {Buffer} chunk */
      const collect = (chunk) => { if (log.length < maxLog) log += chunk.toString('utf8'); };
      child.stdout.on('data', collect);
      child.stderr.on('data', collect);
      child.on('error', reject);
      child.on('close', (code, signal) => {
        if (code === 0) resolve(log);
        else reject(new PreviewError(signal ? `The preview build stopped (${signal}).` : log || `The preview build failed (exit ${code}).`));
      });
    });
  }

  /** @param {string} name @returns {string | undefined} */
  asset(name) {
    if (!/^[\w.-]+$/.test(name) || name === '.' || name === '..') return undefined;
    const path = join(this.assets, basename(name));
    return relative(this.assets, path).split(sep).length === 1 ? path : undefined;
  }
}
