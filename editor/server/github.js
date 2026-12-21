import { createHash } from 'node:crypto';
import { draftFile, readArticle } from './article.js';
import { fixedPathMessage } from './drafts.js';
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

/** @typedef {{ id: number, name: string, status: string, conclusion: string | null, html_url: string, app?: { slug: string } }} CheckRun */

const encodePath = (/** @type {string} */ path) => path.split('/').map(encodeURIComponent).join('/');

/** A REST and GraphQL client for one repository, acting with the owner's user token. */
export class GitHub {
  /** @param {{ apiUrl: string, repository: string, token: string, signal?: AbortSignal }} options the signal ends all requests */
  constructor({ apiUrl, repository, token, signal }) {
    this.apiUrl = apiUrl;
    this.repository = repository;
    this.owner = repository.split('/')[0];
    this.token = token;
    this.signal = signal;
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
      signal: this.signal ?? AbortSignal.timeout(20_000),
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

  /** @param {string} path @param {string} ref @returns {Promise<{ sha: string, type?: string, encoding?: string, content?: string } | null>} */
  file(path, ref) {
    return this.optional('GET', `contents/${encodePath(path)}?ref=${encodeURIComponent(ref)}`);
  }

  /**
   * A text file exactly as Git stores it: the decoded text must hash to the blob ID GitHub gives.
   * @param {string} path @param {string} ref @returns {Promise<{ sha: string, content: string } | null>}
   */
  async text(path, ref) {
    const file = await this.file(path, ref);
    if (!file) return null;
    if (file.type !== 'file' || file.encoding !== 'base64' || typeof file.content !== 'string') {
      throw new HttpError(422, `${path} is not a text file that the editor can open.`);
    }
    const content = Buffer.from(file.content, 'base64').toString('utf8');
    if (blobSha(content) !== file.sha) throw new HttpError(422, `${path} is not UTF-8 text.`);
    return { sha: file.sha, content };
  }

  /** @param {number} number */
  pull(number) {
    return this.request('GET', `pulls/${number}`);
  }

  /** @param {string} sha @returns {Promise<CheckRun[]>} */
  async checks(sha) {
    const data = await this.request('GET', `commits/${sha}/check-runs?per_page=100`);
    return data.check_runs;
  }
}

/** Git's object ID for file content, to skip commits that change nothing. */
export const blobSha = (/** @type {string} */ content) => {
  const bytes = Buffer.from(content, 'utf8');
  return createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
};

/**
 * Whether a draft has changes that the editor did not submit or publish: its file compared with the one in its
 * open pull request, or else with the version that its last merge published or that it read. It asks GitHub
 * nothing. Null when the editor has no record of that version.
 * @param {import('./drafts.js').Draft} draft @returns {boolean | null}
 */
export function hasChanges(draft) {
  const { submission, published, upstream } = draft;
  const version = submission?.state === 'open' && submission.pr ? submission.blob : published ? published.blob : upstream?.sha;
  if (!version) return null;
  try {
    return blobSha(draftFile(draft).content) !== version;
  } catch (error) {
    // details that cannot be written to the file yet, such as an empty date, were never published
    if (error instanceof HttpError) return true;
    throw error;
  }
}

/**
 * Whether a draft is only a copy of a published version: no changes of its own and no open pull request.
 * @param {import('./drafts.js').Draft} draft
 */
const isCopy = (draft) => Boolean((draft.source || draft.published) && draft.upstream)
  && draft.submission?.state !== 'open' && hasChanges(draft) === false;

/**
 * The outcome of one named GitHub Actions job on a commit, from its latest run. A check with
 * another name, or from another app, cannot stand in for it.
 * @param {CheckRun[]} runs @param {string} name @returns {'pending' | 'failed' | 'passed'}
 */
export function checkOutcome(runs, name) {
  /** @type {CheckRun | undefined} */
  let latest;
  for (const run of runs) {
    if (run.name === name && run.app?.slug === 'github-actions' && (!latest || run.id > latest.id)) latest = run;
  }
  if (!latest || latest.status !== 'completed') return 'pending';
  return latest.conclusion === 'success' ? 'passed' : 'failed';
}

/**
 * Publishing: commit the article file to the draft's editor branch, open a pull request against
 * the protected base branch and ask GitHub to merge it once the required check passes.
 */
export class Publisher {
  /**
   * @param {{ store: import('./drafts.js').DraftStore, repository: string, baseBranch: string, apiUrl: string,
   *   requiredCheck: string, releaseCheck: string }} options
   */
  constructor({ store, repository, baseBranch, apiUrl, requiredCheck, releaseCheck }) {
    this.store = store;
    this.repository = repository;
    this.baseBranch = baseBranch;
    this.apiUrl = apiUrl;
    this.requiredCheck = requiredCheck;
    this.releaseCheck = releaseCheck;
  }

  /** @param {string} token @param {AbortSignal} [signal] */
  client(token, signal) {
    return new GitHub({ apiUrl: this.apiUrl, repository: this.repository, token, signal });
  }

  /**
   * Opens a published article for editing: reads its file on the base branch and starts a private draft
   * from it, or returns the draft that already edits that file. Nothing is written to GitHub.
   * @param {string} token @param {{ file: string, lang: 'en' | 'it', path: string }} article as the site lists it
   * @returns {Promise<{ draft: import('./drafts.js').Draft, reused: boolean }>}
   */
  edit(token, article) {
    const github = this.client(token);
    // one at a time per file, so two clicks find or create the same draft
    return this.store.lock(`file:${article.file}`, async () => {
      const commit = (await github.request('GET', `git/ref/heads/${this.baseBranch}`)).object.sha;
      const found = await github.text(article.file, commit);
      if (!found) throw new HttpError(409, `${article.file} is not on ${this.baseBranch}. Reload the published list.`);
      const source = readArticle(found.content);
      const address = `${source.fields.lang === 'it' ? '/it' : ''}/posts/${encodeURIComponent(source.slug)}/`;
      if (!source.published || source.fields.lang !== article.lang || address !== article.path) {
        throw new HttpError(409, `${article.file} on ${this.baseBranch} is not the article the site shows. Wait for the site to update, then try again.`);
      }
      /*
       * The draft that edits this version, or one with an open pull request, which then shows any conflict.
       * Each candidate first records what happened to its pull request on GitHub, under its own lock, so a
       * pull request that someone closed or merged does not keep an outdated draft in use. The open pull request
       * of a first publication does not count: its draft is another article with the same file name. The other
       * drafts of this file that only copy an older version are deleted; the ones after the reused draft are not
       * refreshed, so their recorded open pull request keeps them.
       */
      /** @type {import('./drafts.js').Draft | undefined} */
      let reused;
      /** @type {import('./drafts.js').Draft[]} */
      const others = [];
      for (const listed of (await this.store.list()).filter((draft) => draft.path === article.file)) {
        if (reused) {
          others.push(listed);
          continue;
        }
        const { id } = listed;
        const current = await this.store.lock(id, async () => {
          const stored = await this.store.get(id);
          return stored && (await this.#refresh(github, stored)).draft;
        }).catch((/** @type {unknown} */ error) => {
          // a pull request that no longer merges this draft: the draft is not the one to continue
          if (error instanceof HttpError) return null;
          throw error;
        });
        if (!current) continue;
        const submitted = (current.source || current.published) && current.submission?.state === 'open';
        if (submitted || current.upstream?.sha === found.sha) reused = current;
        else others.push(current);
      }
      for (const other of others) await this.#discardCopy(other, found.sha);
      if (reused) return { draft: reused, reused: true };
      const draft = await this.store.create({
        fields: source.fields,
        path: article.file,
        source: { path: article.file, commit, sha: found.sha, content: found.content },
        upstream: { sha: found.sha, commit },
      });
      return { draft, reused: false };
    });
  }

  /**
   * For the published list: deletes the copies whose file the site does not list and the base branch no longer
   * has, such as an article renamed outside the editor. A file that the site lists only after its release is
   * still on the branch. It waits three seconds at most, a draft without a clear answer stays, and a failure
   * only goes to the log, so the list never depends on it.
   * @param {string} token @param {Set<string>} listed the files that the site lists, such as content/posts/a.en.md
   */
  async discardMoved(token, listed) {
    try {
      const github = this.client(token, AbortSignal.timeout(3_000));
      const copies = (await this.store.list()).filter((draft) => draft.path && !listed.has(draft.path) && isCopy(draft));
      await Promise.all(copies.map(async (draft) => {
        const file = await github.file(/** @type {string} */ (draft.path), this.baseBranch).catch(() => undefined);
        if (file === null) await this.#discardCopy(draft);
      }));
    } catch (error) {
      console.error('Could not delete the copies of articles that left the base branch:', error);
    }
  }

  /**
   * Deletes a draft that only copies a published version that the base branch no longer has: Publish would
   * refuse it as stale, and its text is in the branch's history. A save since the draft was read keeps it.
   * @param {import('./drafts.js').Draft} draft @param {string} [current] the file's blob ID on the base branch
   */
  async #discardCopy(draft, current) {
    if (!isCopy(draft) || draft.upstream?.sha === current) return;
    await this.store.remove(draft.id, draft.revision).catch((/** @type {unknown} */ error) => {
      if (!(error instanceof HttpError)) throw error;
    });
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
      if (draft.path && draft.path !== file.path) throw new HttpError(409, fixedPathMessage);

      // record a merge or a close first: an open pull request takes further changes, otherwise a new branch starts
      /** @type {any} */
      let open;
      ({ draft, pr: open } = await this.#refresh(github, draft));
      if (draft.published && !draft.upstream) {
        // without the version that this draft last merged, a change made on the base branch since then cannot be seen
        if (open?.auto_merge) await this.#disableAutoMerge(github, open);
        throw new HttpError(409, this.#unverifiedMessage(file.path));
      }
      // one base commit for the check below and for a new branch, so the base cannot change in between
      const base = (await github.request('GET', `git/ref/heads/${this.baseBranch}`)).object.sha;
      const onBase = await github.file(file.path, base);
      if (draft.upstream) {
        // an article on the base branch: it must still be the version that this draft read or last merged
        if (onBase?.sha !== draft.upstream.sha) {
          if (open?.auto_merge) await this.#disableAutoMerge(github, open);
          throw new HttpError(409, this.#staleMessage(file.path));
        }
      } else if (onBase && !draft.published) {
        // only a merge of this draft may have created the file on the base branch
        throw new HttpError(409, draft.path
          ? `${file.path} is already on ${this.baseBranch} from another change. Close this draft's pull request and start a new draft.`
          : `${file.path} already exists on ${this.baseBranch}. Choose another slug.`);
      }
      let submission = draft.submission;
      if (submission?.state !== 'open') {
        // nothing changed since the last merge: report it instead of opening an empty pull request
        if (onBase?.sha === blobSha(file.content)) {
          return { ...(await this.#status(github, draft)), warning: `${this.baseBranch} already has this version, so there is nothing to publish.` };
        }
        const seq = (submission?.seq ?? 0) + 1;
        submission = { seq, branch: assertEditorBranch(`editor/${draft.id}-${seq}`), state: 'open' };
        draft = await this.store.record(draft, { submission, path: file.path });
      }
      const branch = assertEditorBranch(submission.branch);
      const update = Boolean(draft.published || draft.upstream);

      let head = await github.ref(branch);
      if (!head) {
        try {
          head = await github.request('POST', 'git/refs', { ref: `refs/heads/${branch}`, sha: base });
        } catch (error) {
          // a retry after a lost response finds the branch already there
          if (!(error instanceof GitHubError && error.status === 422)) throw error;
          head = await github.request('GET', `git/ref/heads/${branch}`);
        }
      }

      /*
       * The branch must still have the file as the editor left it: its last commit there, or the base version
       * that the branch started from. A change that someone else pushed to the branch is never written over.
       * The head is read once, and the fast-forward-only update below fails if the branch moves after that.
       */
      const onBranch = (await github.file(file.path, head.object.sha))?.sha;
      if (onBranch !== blobSha(file.content) && onBranch !== (submission.blob ?? draft.upstream?.sha)) {
        if (open?.auto_merge) await this.#disableAutoMerge(github, open);
        throw new HttpError(409, `${branch} has a version of ${file.path} that the editor cannot confirm as its own, so publishing could undo a change made there. Your text stays in this draft. `
          + (submission.pr ? `Close pull request #${submission.pr} on GitHub, then publish again to start a new one.` : `Delete ${branch} on GitHub, then publish again.`));
      }
      if (onBranch !== blobSha(file.content)) {
        const parent = await github.request('GET', `git/commits/${head.object.sha}`);
        const tree = await github.request('POST', 'git/trees', {
          base_tree: parent.tree.sha,
          tree: [{ path: file.path, mode: '100644', type: 'blob', content: file.content }],
        });
        const verb = update ? 'Update' : 'Publish';
        const commit = await github.request('POST', 'git/commits', {
          message: `${verb} "${title}"`, tree: tree.sha, parents: [head.object.sha],
        });
        await github.request('PATCH', `git/refs/heads/${assertEditorBranch(branch)}`, { sha: commit.sha, force: false });
      }
      submission = { ...submission, revision: draft.revision, blob: blobSha(file.content) };
      draft = await this.store.record(draft, { submission });

      let pr = submission.pr ? await github.pull(submission.pr) : await this.#findOrOpen(github, branch, file.path, title, update);
      this.#assertOurs(pr, branch);
      if (pr.title !== title) pr = await github.request('PATCH', `pulls/${pr.number}`, { title });
      submission = { ...submission, pr: pr.number, prNodeId: pr.node_id, prUrl: pr.html_url };
      draft = await this.store.record(draft, { submission });

      // strict branch protection needs an up-to-date branch; GitHub reruns the checks after the update
      if (pr.mergeable_state === 'behind') {
        await github.request('PUT', `pulls/${pr.number}/update-branch`, { expected_head_sha: pr.head.sha });
        pr = await github.pull(pr.number);
        this.#assertOurs(pr, branch);
      }
      await this.#assertChanges(github, pr, file, draft);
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

  /** An open pull request must still merge the draft's branch into the base branch. @param {any} pr @param {string} branch */
  #assertOurs(pr, branch) {
    if (pr.head.ref !== branch || pr.base.ref !== this.baseBranch) {
      throw new HttpError(409, `Pull request #${pr.number} no longer merges ${branch} into ${this.baseBranch}. Close it on GitHub, then publish again.`);
    }
  }

  /**
   * The pull request may change only the article file, to exactly the content the editor wrote. A first
   * publication may only add the file, and the base branch must still not have it. An article that the
   * base branch has may only be modified, and the base branch must still have the version that the draft
   * read or last merged. Otherwise the editor turns auto-merge off and refuses to go on.
   * @param {GitHub} github @param {any} pr @param {{ path: string, content: string }} file @param {import('./drafts.js').Draft} draft
   */
  async #assertChanges(github, pr, file, draft) {
    const refuse = async (/** @type {string} */ message) => {
      await this.#disableAutoMerge(github, pr);
      throw new HttpError(409, message);
    };
    const diff = await github.request('GET', `compare/${encodeURIComponent(this.baseBranch)}...${pr.head.sha}`);
    const files = /** @type {{ filename: string, status: string, sha: string }[]} */ (diff.files ?? []);
    const allowed = draft.upstream ? ['modified'] : draft.published ? ['added', 'modified'] : ['added'];
    const only = files.length === 1 && files[0].filename === file.path && allowed.includes(files[0].status)
      && files[0].sha === blobSha(file.content);
    if (!only) await refuse(`Pull request #${pr.number} changes more than this article, or other content. Close it on GitHub, then publish again.`);
    if (draft.upstream) {
      // someone may have changed the article on the base branch while the pull request was open
      if ((await github.file(file.path, this.baseBranch))?.sha !== draft.upstream.sha) await refuse(this.#staleMessage(file.path));
    } else if (!draft.published && (await github.file(file.path, this.baseBranch))) {
      // another change may have added the same file to the base branch after this branch started
      await refuse(`${file.path} is already on ${this.baseBranch} from another change. Close pull request #${pr.number} and start a new draft.`);
    }
  }

  /** @param {GitHub} github @param {any} pr */
  async #disableAutoMerge(github, pr) {
    if (!pr.auto_merge) return;
    await github.graphql('mutation($id: ID!) { disablePullRequestAutoMerge(input: { pullRequestId: $id }) { clientMutationId } }', { id: pr.node_id });
  }

  /** @param {string} path */
  #staleMessage(path) {
    return `${path} changed on ${this.baseBranch} after this draft read it, so publishing would undo that change. `
      + 'Your text stays in this draft. Close its open pull request, if any, then choose Edit on the published article '
      + 'to start from the current version and copy your changes there.';
  }

  /** @param {string} path */
  #unverifiedMessage(path) {
    return `The editor cannot confirm which version of ${path} this draft last published, so publishing could undo a later change on ${this.baseBranch}. `
      + 'Your text stays in this draft. Close its open pull request, if any, then choose Edit on the published article '
      + 'to start from the current version and copy your changes there.';
  }

  /** @param {GitHub} github @param {string} branch @param {string} path @param {string} title @param {boolean} update */
  async #findOrOpen(github, branch, path, title, update) {
    const find = async () => (await github.request('GET', `pulls?state=open&base=${encodeURIComponent(this.baseBranch)}&head=${encodeURIComponent(`${github.owner}:${branch}`)}`))[0];
    const existing = await find();
    if (existing) return existing;
    try {
      return await github.request('POST', 'pulls', {
        title, head: branch, base: this.baseBranch, maintainer_can_modify: false,
        body: `${update ? 'Updates' : 'Publishes'} \`${path}\` from the site editor. It merges after the required checks pass.`,
      });
    } catch (error) {
      if (!(error instanceof GitHubError && error.status === 422)) throw error;
      const raced = await find();
      if (!raced) throw error;
      return raced;
    }
  }

  /**
   * Turns on auto-merge for the head the editor checked; GitHub then waits for branch protection.
   * When the pull request can merge at once, GitHub refuses auto-merge: then merge directly, but only
   * if the pull request did not move and the required check passed on that head.
   * @param {GitHub} github @param {any} pr
   */
  async #merge(github, pr) {
    try {
      await github.graphql(
        'mutation($id: ID!, $head: GitObjectID!) { enablePullRequestAutoMerge(input: { pullRequestId: $id, mergeMethod: SQUASH, expectedHeadOid: $head }) { clientMutationId } }',
        { id: pr.node_id, head: pr.head.sha },
      );
    } catch (error) {
      const latest = await github.pull(pr.number);
      const unmoved = latest.state === 'open' && latest.head.ref === pr.head.ref && latest.base.ref === this.baseBranch && latest.head.sha === pr.head.sha;
      if (!unmoved || latest.mergeable_state !== 'clean') throw error;
      if (checkOutcome(await github.checks(pr.head.sha), this.requiredCheck) !== 'passed') throw error;
      await github.request('PUT', `pulls/${pr.number}/merge`, { sha: pr.head.sha, merge_method: 'squash' });
    }
  }

  /**
   * Records a merge or a close of the draft's pull request, and returns the pull request while it is open.
   * A pull request that someone retargeted publishes nothing, even when it merged.
   * @param {GitHub} github @param {import('./drafts.js').Draft} draft
   * @returns {Promise<{ draft: import('./drafts.js').Draft, pr?: any }>}
   */
  async #refresh(github, draft) {
    const submission = draft.submission;
    if (submission?.state !== 'open' || !submission.pr) {
      // an older editor did not record the file that the merge published: find it in the recorded merge
      if (!draft.published || draft.published.blob || submission?.state !== 'merged') return { draft };
      const version = await this.#mergedVersion(github, draft.path, submission);
      if (!version) return { draft };
      return { draft: await this.store.record(draft, { published: { ...draft.published, blob: version.sha }, upstream: draft.upstream ?? version }) };
    }
    const pr = await github.pull(submission.pr);
    if (pr.state === 'open') {
      this.#assertOurs(pr, submission.branch);
      return { draft, pr };
    }
    if (!pr.merged || pr.base.ref !== this.baseBranch || pr.head.ref !== submission.branch) {
      return { draft: await this.store.record(draft, { submission: { ...submission, state: 'closed' } }) };
    }
    const merged = { ...submission, state: /** @type {const} */ ('merged'), mergeCommit: pr.merge_commit_sha };
    const version = await this.#mergedVersion(github, draft.path, merged, pr);
    /*
     * The next publication must replace exactly the version that the draft submitted. If someone changed the file
     * in the pull request before it merged, the base branch has another version, which this draft must not undo.
     */
    const upstream = submission.blob ? { sha: submission.blob, commit: pr.merge_commit_sha } : version;
    return {
      draft: await this.store.record(draft, {
        submission: merged,
        published: { revision: submission.revision ?? 0, mergedAt: pr.merged_at, ...(version ? { blob: version.sha } : {}) },
        ...(upstream ? { upstream } : {}),
      }),
    };
  }

  /**
   * The article version that a merge published: the file in the recorded merge commit, which must be the file
   * on the merged pull request's head. Never what the draft submitted, or the base branch as it is now. Null
   * when that cannot be confirmed.
   * @param {GitHub} github @param {string | null} path @param {import('./drafts.js').Submission} submission @param {any} [pr]
   */
  async #mergedVersion(github, path, submission, pr) {
    if (!path || !submission.pr || !submission.mergeCommit) return null;
    const merged = pr ?? await github.pull(submission.pr);
    if (!merged.merged || merged.merge_commit_sha !== submission.mergeCommit || merged.base.ref !== this.baseBranch || merged.head.ref !== submission.branch) {
      return null;
    }
    const [published, head] = await Promise.all([github.file(path, submission.mergeCommit), github.file(path, merged.head.sha)]);
    return published && published.sha === head?.sha ? { sha: published.sha, commit: submission.mergeCommit } : null;
  }

  /** @param {string} token @param {string} id */
  status(token, id) {
    const github = this.client(token);
    return this.store.lock(id, async () => this.#status(github, await this.store.require(id)));
  }

  /**
   * For the drafts list: records which submitted pull requests merged or closed since the editor last looked,
   * as auto-merge does after the owner left. It asks only about drafts with an open submission, ten at a time,
   * and stops after three seconds, also when a draft is in use. A draft that GitHub gives no valid answer for
   * keeps its recorded state, and opening it shows the reason. Only a refused token fails at once, because it
   * ends the session.
   * @param {string} token
   */
  async refreshSubmitted(token) {
    const submitted = (await this.store.list()).filter(({ submission }) => submission?.state === 'open' && submission.pr);
    if (!submitted.length) return;
    const deadline = AbortSignal.timeout(3_000);
    const github = this.client(token, deadline);
    const refresh = async () => {
      while (submitted.length && !deadline.aborted) {
        await Promise.all(submitted.splice(0, 10).map(({ id }) => this.store.lock(id, async () => {
          const draft = await this.store.get(id);
          if (draft) await this.#refresh(github, draft);
        }).catch((error) => {
          if (error instanceof GitHubError && error.status === 401) throw error;
        })));
      }
    };
    await Promise.race([refresh(), new Promise((resolve) => deadline.addEventListener('abort', resolve))]);
  }

  /** @param {GitHub} github @param {import('./drafts.js').Draft} stored */
  async #status(github, stored) {
    const { draft, pr } = await this.#refresh(github, stored);
    const submission = draft.submission;
    // the article changed on the base branch after this draft read or merged it: publishing would undo that change
    const stale = Boolean(draft.upstream && draft.path && (await github.file(draft.path, this.baseBranch))?.sha !== draft.upstream.sha);
    // or the editor cannot tell which version an older publication merged
    const unverified = Boolean(draft.published && !draft.upstream);
    const pull = submission?.pr ? { number: submission.pr, url: submission.prUrl, revision: submission.revision } : undefined;
    if (stale || unverified) {
      return { state: stale ? 'stale' : 'unverified', pull, open: Boolean(pull && submission?.state === 'open'), revision: draft.revision };
    }
    if (!submission?.pr) return { state: draft.published || draft.source ? 'published' : 'unpublished', revision: draft.revision };
    if (submission.state === 'closed') return { state: 'closed', pull, revision: draft.revision };
    if (submission.state === 'merged') {
      const runs = submission.mergeCommit ? await github.checks(submission.mergeCommit) : [];
      return { state: 'merged', pull, release: checkOutcome(runs, this.releaseCheck), checks: runs.map(publicRun), revision: draft.revision };
    }
    const runs = await github.checks(pr.head.sha);
    const checks = checkOutcome(runs, this.requiredCheck);
    /** @type {string} */
    let state = checks === 'failed' ? 'checks-failed' : checks === 'pending' ? 'checks-pending' : 'checks-passed';
    if (pr.mergeable_state === 'dirty') state = 'conflict';
    else if (pr.mergeable_state === 'behind') state = 'behind';
    return { state, pull, autoMerge: Boolean(pr.auto_merge), checks: runs.map(publicRun), revision: draft.revision };
  }
}

/** @param {CheckRun} run */
const publicRun = ({ name, status, conclusion, html_url }) => ({ name, status, conclusion, url: html_url });
