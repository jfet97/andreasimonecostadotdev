import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * @typedef {object} Config
 * @property {string} origin public origin of the editor, such as https://editor.example.com
 * @property {number} ownerId immutable numeric ID of the only GitHub account allowed to sign in
 * @property {string} clientId GitHub App client ID
 * @property {string} clientSecret GitHub App client secret
 * @property {string} repository owner/name of the site repository
 * @property {string} baseBranch protected branch that pull requests target
 * @property {string} requiredCheck GitHub Actions job that must pass before a pull request merges
 * @property {string} releaseCheck GitHub Actions job that publishes the site after a merge
 * @property {string} siteOrigin public origin of the site, which lists its published articles
 * @property {string} dataDir private folder for drafts
 * @property {string} tmpDir folder for preview builds
 * @property {string} githubUrl GitHub web origin, for OAuth
 * @property {string} apiUrl GitHub API origin
 * @property {string} host
 * @property {number} port
 */

const local = new Set(['localhost', '127.0.0.1', '[::1]']);

/** @param {NodeJS.ProcessEnv} env */
export function loadConfig(env = process.env) {
  /** @param {string} name */
  const required = (name) => {
    const value = env[name]?.trim();
    if (!value) throw new Error(`Set ${name}.`);
    return value;
  };
  /** @param {string} name @param {string} fallback */
  const origin = (name, fallback) => {
    const value = env[name]?.trim() || fallback;
    const url = new URL(value);
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local.has(url.hostname))) {
      throw new Error(`${name} must use HTTPS.`);
    }
    // an origin only: the editor compares it with each request's host
    if (value.replace(/\/$/, '') !== url.origin) throw new Error(`${name} must be an origin only, such as https://editor.example.com.`);
    return url.origin;
  };

  const ownerId = required('EDITOR_OWNER_ID');
  if (!/^[1-9]\d{0,15}$/.test(ownerId)) throw new Error('EDITOR_OWNER_ID must be the numeric GitHub user ID.');
  const repository = env.EDITOR_REPOSITORY?.trim() || 'jfet97/andreasimonecostadotdev';
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository)) throw new Error('EDITOR_REPOSITORY must be owner/name.');
  const baseBranch = env.EDITOR_BASE_BRANCH?.trim() || 'main';
  if (!/^[\w.-]+$/.test(baseBranch) || baseBranch.startsWith('editor')) throw new Error('EDITOR_BASE_BRANCH is not valid.');
  const clientSecret = readFileSync(required('EDITOR_GITHUB_CLIENT_SECRET_FILE'), 'utf8').trim();
  if (!clientSecret) throw new Error('The GitHub App client secret file is empty.');
  const port = Number(env.EDITOR_PORT || 8080);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('EDITOR_PORT is not valid.');

  return /** @type {Config} */ ({
    origin: origin('EDITOR_PUBLIC_ORIGIN', required('EDITOR_PUBLIC_ORIGIN')),
    ownerId: Number(ownerId),
    clientId: required('EDITOR_GITHUB_CLIENT_ID'),
    clientSecret,
    repository,
    baseBranch,
    requiredCheck: env.EDITOR_REQUIRED_CHECK?.trim() || 'Verify site',
    releaseCheck: env.EDITOR_RELEASE_CHECK?.trim() || 'publish',
    siteOrigin: origin('EDITOR_SITE_ORIGIN', 'https://andreasimonecosta.dev'),
    dataDir: required('EDITOR_DATA_DIR'),
    tmpDir: env.EDITOR_TMP_DIR?.trim() || join(tmpdir(), 'site-editor'),
    githubUrl: origin('EDITOR_GITHUB_URL', 'https://github.com'),
    apiUrl: origin('EDITOR_GITHUB_API_URL', 'https://api.github.com'),
    host: env.EDITOR_HOST?.trim() || '0.0.0.0',
    port,
  });
}
