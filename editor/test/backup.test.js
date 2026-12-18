import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, test } from 'node:test';

const run = promisify(execFile);
const script = new URL('../backup/backup.sh', import.meta.url).pathname;
const first = '0123456789abcdef';
const second = 'fedcba9876543210';

let folder = '';
let drafts = '';
let remote = '';

beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), 'editor-backup-'));
  drafts = join(folder, 'data', 'drafts');
  remote = join(folder, 'remote.git');
  await mkdir(drafts, { recursive: true });
  await git('init', '--quiet', '--bare', '--initial-branch=main', remote);
});
afterEach(() => rm(folder, { recursive: true, force: true }));

/** @param {string[]} args */
async function git(...args) {
  return (await run('git', args, { env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } })).stdout.trim();
}

/** one run of the backup, which leaves no Git folder behind */
async function backup() {
  const temporary = join(folder, 'tmp');
  await mkdir(temporary, { recursive: true });
  const env = { PATH: process.env.PATH, HOME: folder, TMPDIR: temporary, BACKUP_REPOSITORY: remote, BACKUP_DRAFTS_DIR: drafts };
  try {
    return (await run('sh', [script], { env })).stdout.trim();
  } finally {
    assert.deepEqual(await readdir(temporary), []);
  }
}

/** the files on the backup's main branch, with their content */
async function backedUp() {
  const names = (await git('--git-dir', remote, 'ls-tree', '--name-only', 'main')).split('\n').filter(Boolean);
  return Object.fromEntries(await Promise.all(names.map(async (name) => [name, await git('--git-dir', remote, 'show', `main:${name}`)])));
}

const commits = async () => Number(await git('--git-dir', remote, 'rev-list', '--count', 'main'));

/** @param {string} id @param {number} revision */
const save = (id, revision) => writeFile(join(drafts, `${id}.json`), JSON.stringify({ id, revision }), { mode: 0o600 });

test('makes no commit while there is no draft', async () => {
  assert.equal(await backup(), 'No draft changed.');
  await assert.rejects(git('--git-dir', remote, 'rev-parse', '--verify', 'main'));
});

test('backs up only the drafts, and commits only when one changed', async () => {
  await save(first, 1);
  await writeFile(join(drafts, `${first}.json.0a1b2c.tmp`), 'half a save');
  await writeFile(join(folder, 'data', 'sessions'), 'secret');
  await writeFile(join(drafts, 'sessions'), 'secret');
  assert.equal(await backup(), 'Backed up the drafts: 1 changed.');
  assert.deepEqual(await backedUp(), { [`${first}.json`]: JSON.stringify({ id: first, revision: 1 }) });

  assert.equal(await backup(), 'No draft changed.');
  assert.equal(await commits(), 1);

  await save(first, 2);
  await save(second, 1);
  assert.equal(await backup(), 'Backed up the drafts: 2 changed.');
  await rename(join(drafts, `${first}.json`), join(folder, 'deleted.json'));
  assert.equal(await backup(), 'Backed up the drafts: 1 changed.');
  assert.deepEqual(Object.keys(await backedUp()), [`${second}.json`]);
  assert.equal(await commits(), 3);
  // the history still has the deleted draft
  assert.equal(await git('--git-dir', remote, 'show', `main~1:${first}.json`), JSON.stringify({ id: first, revision: 2 }));
});

test('keeps the backup when the drafts folder is empty', async () => {
  await save(first, 1);
  await backup();
  // a new volume, before a restore
  await rename(join(drafts, `${first}.json`), join(folder, 'lost.json'));
  await assert.rejects(backup(), (/** @type {{ stderr: string }} */ error) => error.stderr.includes('The drafts folder is empty, but the backup has drafts'));
  assert.deepEqual(Object.keys(await backedUp()), [`${first}.json`]);
  assert.equal(await commits(), 1);
});

test('builds on commits that reached the backup from elsewhere', async () => {
  await save(first, 1);
  await backup();
  // someone pushed to the backup in the meantime
  const clone = join(folder, 'clone');
  await git('clone', '--quiet', remote, clone);
  await writeFile(join(clone, 'README.md'), 'Drafts of the editor.\n');
  await git('-C', clone, 'add', 'README.md');
  await git('-C', clone, '-c', 'user.name=Owner', '-c', 'user.email=owner@localhost', 'commit', '--quiet', '-m', 'Describe the backup');
  await git('-C', clone, 'push', '--quiet', 'origin', 'main');

  await save(first, 2);
  assert.equal(await backup(), 'Backed up the drafts: 2 changed.');
  assert.equal(await commits(), 3);
  // the branch holds the drafts folder and nothing else
  assert.deepEqual(await backedUp(), { [`${first}.json`]: JSON.stringify({ id: first, revision: 2 }) });
});

test('fails when the backup repository cannot be reached', async () => {
  await save(first, 1);
  remote = join(folder, 'missing.git');
  await assert.rejects(backup(), (/** @type {{ code: number }} */ error) => error.code !== 0);
});
