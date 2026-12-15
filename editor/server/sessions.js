import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
import { open, readFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';

/** @typedef {import('./auth.js').Session} Session */

const cipher = 'aes-256-gcm';
const nonceLength = 12;
const authTagLength = 16;

/**
 * The editor's sessions in one private file, so that a restart does not sign the owner out. The file is encrypted
 * and authenticated as a whole. Its key is not stored anywhere: it comes from the GitHub App's client secret, and
 * only for this purpose, App, owner and origin. When one of them changes, the file cannot be read any more, and
 * its sessions have ended.
 */
export class SessionFile {
  #key;

  /** Whether the disk has no session that ended, after the last save. @type {Promise<boolean>} */
  saved = Promise.resolve(true);

  /** @param {import('./config.js').Config} config */
  constructor(config) {
    this.folder = config.dataDir;
    this.path = join(config.dataDir, 'sessions');
    this.temporary = `${this.path}.tmp`;
    const context = JSON.stringify(['site-editor sessions v1', config.origin, config.githubUrl, config.apiUrl, config.clientId, config.ownerId]);
    this.#key = Buffer.from(hkdfSync('sha256', config.clientSecret, '', context, 32));
  }

  /** The saved sessions, or none when the file is missing, damaged or from another key. @returns {Promise<[string, Session][]>} */
  async load() {
    try {
      const data = await readFile(this.path);
      const decipher = createDecipheriv(cipher, this.#key, data.subarray(0, nonceLength), { authTagLength });
      decipher.setAuthTag(data.subarray(nonceLength, nonceLength + authTagLength));
      return JSON.parse(Buffer.concat([decipher.update(data.subarray(nonceLength + authTagLength)), decipher.final()]).toString('utf8'));
    } catch (error) {
      if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'ENOENT') console.warn('The saved editor sessions cannot be read. Sign in again.');
      return [];
    }
  }

  /**
   * Replaces the saved sessions with the given ones, as they are when this save starts. Saves run one at a time.
   * When the new file cannot be written, the old one is deleted: it could bring back a session that ended.
   * @param {Map<string, Session>} sessions @returns {Promise<boolean>} false when that fails too
   */
  save(sessions) {
    this.saved = this.saved.then(async () => {
      try {
        await (sessions.size ? this.#write(JSON.stringify([...sessions])) : this.#remove());
        return true;
      } catch (error) {
        // only the code: nothing about the sessions goes to the log
        console.error(`The editor sessions could not be saved (${/** @type {NodeJS.ErrnoException} */ (error).code}).`);
        return this.#remove().then(() => true, () => false);
      }
    });
    return this.saved;
  }

  /** @param {string} text */
  async #write(text) {
    const nonce = randomBytes(nonceLength);
    const encrypt = createCipheriv(cipher, this.#key, nonce, { authTagLength });
    const body = Buffer.concat([encrypt.update(text, 'utf8'), encrypt.final()]);
    const file = await open(this.temporary, 'w', 0o600);
    try {
      await file.writeFile(Buffer.concat([nonce, encrypt.getAuthTag(), body]));
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(this.temporary, this.path);
    await this.#syncFolder();
  }

  async #remove() {
    for (const path of [this.path, this.temporary]) await rm(path, { recursive: true, force: true });
    await this.#syncFolder();
  }

  /** Makes a rename or a removal last through a power loss. */
  async #syncFolder() {
    const folder = await open(this.folder, 'r');
    try {
      await folder.sync();
    } finally {
      await folder.close();
    }
  }
}
