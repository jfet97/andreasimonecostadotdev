import { randomBytes } from 'node:crypto';
import { mkdir, readdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { articlePath, emptyFields, normalizeFields } from './article.js';
import { HttpError } from './http.js';

/**
 * @typedef {import('./article.js').Fields} Fields
 * @typedef {object} Submission the latest pull request for a draft
 * @property {number} seq
 * @property {string} branch
 * @property {'open' | 'merged' | 'closed'} state
 * @property {number} [revision] draft revision committed on the branch
 * @property {string} [blob] Git blob ID of the file committed on the branch
 * @property {number} [pr]
 * @property {string} [prNodeId]
 * @property {string} [prUrl]
 * @property {string} [mergeCommit]
 * @typedef {object} Draft
 * @property {string} id
 * @property {number} revision
 * @property {string} createdAt
 * @property {string} updatedAt
 * @property {Fields} fields
 * @property {string | null} path repository file of the article, fixed by its first submission
 * @property {Submission | null} submission
 * @property {{ revision: number, mergedAt: string, blob?: string } | null} published last merged version, with the Git
 *   blob ID of the file in that merge when GitHub confirmed it: not always the file that the draft submitted
 * @property {Source | null} [source] the published file that this draft edits, as it was read; it never changes
 * @property {{ sha: string, commit: string } | null} [upstream] the blob that the article file must still have
 *   on the base branch for the next publication: the version this draft read or last submitted and merged
 * @typedef {object} Source
 * @property {string} path
 * @property {string} commit the base branch commit it was read from
 * @property {string} sha its Git blob ID
 * @property {string} content
 */

export const fixedPathMessage = 'The slug and language are fixed once the article is submitted.';

const idPattern = /^[0-9a-f]{16}$/;
const maxDrafts = 500;

/** Drafts live only in the private data folder, one JSON file each. */
export class DraftStore {
  /** @type {Map<string, Promise<unknown>>} */
  #locks = new Map();

  /** @param {string} dataDir */
  constructor(dataDir) {
    this.dir = join(dataDir, 'drafts');
  }

  async init() {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
  }

  /**
   * Runs one change at a time per draft, so saves and publishing never interleave.
   * @template T @param {string} id @param {() => Promise<T>} task @returns {Promise<T>}
   */
  lock(id, task) {
    const previous = this.#locks.get(id) ?? Promise.resolve();
    const next = previous.then(task, task);
    const settled = next.catch(() => {});
    this.#locks.set(id, settled);
    settled.then(() => { if (this.#locks.get(id) === settled) this.#locks.delete(id); });
    return next;
  }

  /** @param {string} id */
  #path(id) {
    if (!idPattern.test(id)) throw new HttpError(404, 'Draft not found.');
    return join(this.dir, `${id}.json`);
  }

  /** @param {string} id @returns {Promise<Draft | null>} */
  async get(id) {
    try {
      return JSON.parse(await readFile(this.#path(id), 'utf8'));
    } catch (error) {
      if (/** @type {NodeJS.ErrnoException} */ (error).code === 'ENOENT') return null;
      throw error;
    }
  }

  /** @param {string} id */
  async require(id) {
    const draft = await this.get(id);
    if (!draft) throw new HttpError(404, 'Draft not found.');
    return draft;
  }

  /** @param {Draft} draft */
  async #write(draft) {
    const path = this.#path(draft.id);
    const temporary = `${path}.${randomBytes(6).toString('hex')}.tmp`;
    await writeFile(temporary, JSON.stringify(draft), { mode: 0o600 });
    await rename(temporary, path);
    return draft;
  }

  async list() {
    const names = (await readdir(this.dir)).filter((name) => /^[0-9a-f]{16}\.json$/.test(name));
    const drafts = await Promise.all(names.map((name) => this.get(name.slice(0, -5))));
    return drafts.filter((draft) => draft !== null).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  /** @param {Partial<Pick<Draft, 'fields' | 'path' | 'source' | 'upstream'>>} [start] a published article to edit */
  async create(start = {}) {
    if ((await readdir(this.dir)).length >= maxDrafts) throw new HttpError(409, 'There are too many drafts.');
    const now = new Date().toISOString();
    return this.#write({
      id: randomBytes(8).toString('hex'), revision: 1, createdAt: now, updatedAt: now, fields: emptyFields(), path: null, submission: null, published: null,
      ...start,
    });
  }

  /** @param {string} id @param {unknown} revision @param {unknown} input */
  update(id, revision, input) {
    return this.lock(id, async () => {
      const draft = await this.require(id);
      if (revision !== draft.revision) throw new HttpError(409, 'This draft changed elsewhere. Load the latest version.', { draft });
      const fields = normalizeFields(input);
      // an edited published file keeps its historical name, so compare the slug and language themselves
      const moved = draft.source ? fields.slug !== draft.fields.slug || fields.lang !== draft.fields.lang : articlePath(fields) !== draft.path;
      if (draft.path && moved) {
        throw new HttpError(409, fixedPathMessage, { locked: { slug: draft.fields.slug, lang: draft.fields.lang } });
      }
      return this.#write({ ...draft, fields, revision: draft.revision + 1, updatedAt: new Date().toISOString() });
    });
  }

  /**
   * Stores publishing progress without changing the content revision. Call it inside lock().
   * @param {Draft} draft @param {Partial<Pick<Draft, 'path' | 'submission' | 'published' | 'upstream'>>} changes
   */
  record(draft, changes) {
    return this.#write({ ...draft, ...changes });
  }

  /** @param {string} id @param {unknown} revision */
  remove(id, revision) {
    return this.lock(id, async () => {
      const draft = await this.require(id);
      if (revision !== draft.revision) throw new HttpError(409, 'This draft changed elsewhere. Load the latest version.', { draft });
      await unlink(this.#path(id));
    });
  }
}
