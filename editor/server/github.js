import { createHash } from 'node:crypto';
import { HttpError } from './http.js';

export class GitHubError extends Error {
  /** @param {number} status @param {string} message */
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const branchPattern = /^editor\/[0-9a-f]{16}-[1-9]\d*$/;

/** Every write goes to a branch that the editor created, never to the base branch. */
export function assertEditorBranch(/** @type {string} */ branch) {
  if (!branchPattern.test(branch)) throw new Error(`Refusing to write to ${branch}.`);
  return branch;
}

const encodePath = (/** @type {string} */ path) => path.split('/').map(encodeURIComponent).join('/');

/** A REST and GraphQL client for one repository, acting with the owner's user token. */
export class GitHub {
  /** @param {{ apiUrl: string, repository: string, token: string }} options */
  constructor({ apiUrl, repository, token }) {
    this.apiUrl = apiUrl;
    this.repository = repository;
    this.owner = repository.split('/')[0];
    this.token = token;
  }

  /**
   * @param {string} method @param {string} path relative to the repository unless it starts with /
   * @param {unknown} [body] @returns {Promise<any>}
   */
  async request(method, path, body) {
    const url = `${this.apiUrl}${path.startsWith('/') ? path : `/repos/${this.repository}/${path}`}`;
    const response = await fetch(url, {
      method,
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${this.token}`,
        'User-Agent': 'site-editor',
        'X-GitHub-Api-Version': '2022-11-28',
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(20_000),
    });
    const text = await response.text();
    /** @type {any} */
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { /* keep null */ }
    if (!response.ok) throw new GitHubError(response.status, data?.message ?? `GitHub answered HTTP ${response.status}.`);
    return data;
  }

  /** @param {string} method @param {string} path @returns {Promise<any>} */
  async optional(method, path) {
    try {
      return await this.request(method, path);
    } catch (error) {
      if (error instanceof GitHubError && error.status === 404) return null;
      throw error;
    }
  }

  /** @param {string} query @param {Record<string, unknown>} variables */
  async graphql(query, variables) {
    const data = await this.request('POST', '/graphql', { query, variables });
    if (data?.errors?.length) throw new GitHubError(422, data.errors.map((/** @type {{ message: string }} */ error) => error.message).join(' '));
    return data.data;
  }

  /** @param {string} branch */
  ref(branch) {
    return this.optional('GET', `git/ref/heads/${branch}`);
  }

  /** @param {string} path @param {string} ref @returns {Promise<{ sha: string } | null>} */
  file(path, ref) {
    return this.optional('GET', `contents/${encodePath(path)}?ref=${encodeURIComponent(ref)}`);
  }

  /** @param {number} number */
  pull(number) {
    return this.request('GET', `pulls/${number}`);
  }

  /** @param {string} sha */
  async checks(sha) {
    const data = await this.request('GET', `commits/${sha}/check-runs?per_page=100`);
    return /** @type {{ name: string, status: string, conclusion: string | null, html_url: string }[]} */ (data.check_runs);
  }
}

/** Git's object ID for file content, to skip commits that change nothing. */
export const blobSha = (/** @type {string} */ content) => {
  const bytes = Buffer.from(content, 'utf8');
  return createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
};

const failed = new Set(['failure', 'timed_out', 'cancelled', 'action_required', 'startup_failure', 'stale']);

/** @param {{ status: string, conclusion: string | null }[]} runs @returns {'pending' | 'failed' | 'passed'} */
export function summarizeChecks(runs) {
  if (runs.some((run) => run.status === 'completed' && failed.has(run.conclusion ?? ''))) return 'failed';
  if (!runs.length || runs.some((run) => run.status !== 'completed')) return 'pending';
  return 'passed';
}

/**
 * Publishing: commit the article file to the draft's editor branch, open a pull request against
 * the protected base branch and ask GitHub to merge it once the required checks pass.
 */
export class Publisher {
  /**
   * @param {{ store: import('./drafts.js').DraftStore, repository: string, baseBranch: string, apiUrl: string }} options
   */
  constructor({ store, repository, baseBranch, apiUrl }) {
    this.store = store;
    this.repository = repository;
    this.baseBranch = baseBranch;
    this.apiUrl = apiUrl;
  }

  /** @param {string} token */
  client(token) {
    return new GitHub({ apiUrl: this.apiUrl, repository: this.repository, token });
  }

  /**
   * @param {string} token @param {string} id @param {unknown} revision
   * @param {{ path: string, content: string }} file @param {string} title
   */
  publish(token, id, revision, file, title) {
    const github = this.client(token);
    return this.store.lock(id, async () => {
      let draft = await this.store.require(id);
      if (revision !== draft.revision) throw new HttpError(409, 'This draft changed elsewhere. Load the latest version before publishing.');
      if (draft.published && draft.published.path !== file.path) {
        throw new HttpError(409, 'The slug and language cannot change after publication.');
      }

      // an open pull request takes further changes; after a merge or a close, the next publish starts a new branch
      ({ draft } = await this.#refresh(github, draft));
      let submission = draft.submission;
      if (submission?.state !== 'open') {
        const seq = (submission?.seq ?? 0) + 1;
        submission = { seq, branch: assertEditorBranch(`editor/${draft.id}-${seq}`), state: 'open' };
        draft = await this.store.record(draft, { submission });
      }
      const branch = assertEditorBranch(submission.branch);

      if (!draft.published && (await github.file(file.path, this.baseBranch))) {
        throw new HttpError(409, `${file.path} already exists on ${this.baseBranch}. Choose another slug.`);
      }

      let head = await github.ref(branch);
      if (!head) {
        const base = await github.request('GET', `git/ref/heads/${this.baseBranch}`);
        try {
          head = await github.request('POST', 'git/refs', { ref: `refs/heads/${branch}`, sha: base.object.sha });
        } catch (error) {
          // a retry after a lost response finds the branch already there
          if (!(error instanceof GitHubError && error.status === 422)) throw error;
          head = await github.request('GET', `git/ref/heads/${branch}`);
        }
      }

      const current = await github.file(file.path, branch);
      const previous = submission.path && submission.path !== file.path ? await github.file(submission.path, branch) : null;
      if (current?.sha !== blobSha(file.content) || previous) {
        const parent = await github.request('GET', `git/commits/${head.object.sha}`);
        const tree = await github.request('POST', 'git/trees', {
          base_tree: parent.tree.sha,
          tree: [
            { path: file.path, mode: '100644', type: 'blob', content: file.content },
            ...(previous && submission.path ? [{ path: submission.path, mode: '100644', type: 'blob', sha: null }] : []),
          ],
        });
        const verb = draft.published ? 'Update' : 'Publish';
        const commit = await github.request('POST', 'git/commits', {
          message: `${verb} "${title}"`, tree: tree.sha, parents: [head.object.sha],
        });
        await github.request('PATCH', `git/refs/heads/${assertEditorBranch(branch)}`, { sha: commit.sha, force: false });
      }
      submission = { ...submission, path: file.path, revision: draft.revision };
      draft = await this.store.record(draft, { submission });

      let pr = submission.pr ? await github.pull(submission.pr) : await this.#findOrOpen(github, branch, file.path, title);
      if (pr.head.ref !== branch || pr.base.ref !== this.baseBranch) throw new Error('The pull request does not match the draft branch.');
      if (pr.title !== title) pr = await github.request('PATCH', `pulls/${pr.number}`, { title });
      submission = { ...submission, pr: pr.number, prNodeId: pr.node_id, prUrl: pr.html_url };
      draft = await this.store.record(draft, { submission });

      // strict branch protection needs an up-to-date branch; GitHub reruns the checks after the update
      if (pr.mergeable_state === 'behind') {
        await github.request('PUT', `pulls/${pr.number}/update-branch`, { expected_head_sha: pr.head.sha });
        pr = await github.pull(pr.number);
      }
      /** @type {string | undefined} */
      let warning;
      if (!pr.auto_merge) {
        try {
          await this.#merge(github, pr);
        } catch (error) {
          if (!(error instanceof GitHubError)) throw error;
          warning = `Pull request #${pr.number} is open, but GitHub did not schedule the merge: ${error.message}`;
        }
      }
      return { ...(await this.#status(github, draft)), warning };
    });
  }

  /** @param {GitHub} github @param {string} branch @param {string} path @param {string} title */
  async #findOrOpen(github, branch, path, title) {
    const find = async () => (await github.request('GET', `pulls?state=open&base=${encodeURIComponent(this.baseBranch)}&head=${encodeURIComponent(`${github.owner}:${branch}`)}`))[0];
    const existing = await find();
    if (existing) return existing;
    try {
      return await github.request('POST', 'pulls', {
        title, head: branch, base: this.baseBranch, maintainer_can_modify: false,
        body: `Publishes \`${path}\` from the site editor. It merges after the required checks pass.`,
      });
    } catch (error) {
      if (!(error instanceof GitHubError && error.status === 422)) throw error;
      const raced = await find();
      if (!raced) throw error;
      return raced;
    }
  }

  /**
   * Turns on auto-merge, which waits for branch protection. When the checks already passed,
   * GitHub refuses auto-merge, so merge directly, pinned to the head that passed.
   * @param {GitHub} github @param {any} pr
   */
  async #merge(github, pr) {
    try {
      await github.graphql(
        'mutation($id: ID!) { enablePullRequestAutoMerge(input: { pullRequestId: $id, mergeMethod: SQUASH }) { clientMutationId } }',
        { id: pr.node_id },
      );
    } catch (error) {
      const latest = await github.pull(pr.number);
      if (latest.mergeable_state !== 'clean' || summarizeChecks(await github.checks(latest.head.sha)) !== 'passed') throw error;
      await github.request('PUT', `pulls/${latest.number}/merge`, { sha: latest.head.sha, merge_method: 'squash' });
    }
  }

  /**
   * Records a merge or a close of the draft's pull request, and returns the pull request while it is open.
   * @param {GitHub} github @param {import('./drafts.js').Draft} draft
   * @returns {Promise<{ draft: import('./drafts.js').Draft, pr?: any }>}
   */
  async #refresh(github, draft) {
    const submission = draft.submission;
    if (submission?.state !== 'open' || !submission.pr) return { draft };
    const pr = await github.pull(submission.pr);
    if (pr.state === 'open') return { draft, pr };
    if (!pr.merged) return { draft: await this.store.record(draft, { submission: { ...submission, state: 'closed' } }) };
    return {
      draft: await this.store.record(draft, {
        submission: { ...submission, state: 'merged', mergeCommit: pr.merge_commit_sha },
        published: { path: submission.path ?? '', revision: submission.revision ?? 0, mergedAt: pr.merged_at },
      }),
    };
  }

  /** @param {string} token @param {string} id */
  status(token, id) {
    const github = this.client(token);
    return this.store.lock(id, async () => this.#status(github, await this.store.require(id)));
  }

  /** @param {GitHub} github @param {import('./drafts.js').Draft} stored */
  async #status(github, stored) {
    const { draft, pr } = await this.#refresh(github, stored);
    const submission = draft.submission;
    if (!submission?.pr) return { state: draft.published ? 'published' : 'unpublished', revision: draft.revision };
    const pull = { number: submission.pr, url: submission.prUrl, revision: submission.revision };
    if (submission.state === 'closed') return { state: 'closed', pull, revision: draft.revision };
    if (submission.state === 'merged') {
      const runs = submission.mergeCommit ? await github.checks(submission.mergeCommit) : [];
      return { state: 'merged', pull, release: summarizeChecks(runs), checks: runs.map(publicRun), revision: draft.revision };
    }
    const runs = await github.checks(pr.head.sha);
    const checks = summarizeChecks(runs);
    /** @type {string} */
    let state = checks === 'failed' ? 'checks-failed' : checks === 'pending' ? 'checks-pending' : 'checks-passed';
    if (pr.mergeable_state === 'dirty') state = 'conflict';
    else if (pr.mergeable_state === 'behind') state = 'behind';
    return { state, pull, autoMerge: Boolean(pr.auto_merge), checks: runs.map(publicRun), revision: draft.revision };
  }
}

/** @param {{ name: string, status: string, conclusion: string | null, html_url: string }} run */
const publicRun = ({ name, status, conclusion, html_url }) => ({ name, status, conclusion, url: html_url });
