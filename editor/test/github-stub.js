import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';

const sha = () => randomBytes(20).toString('hex');
const blob = (/** @type {string} */ content) => {
  const bytes = Buffer.from(content, 'utf8');
  return createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
};

/**
 * A small in-memory stand-in for GitHub: OAuth with PKCE, /user, and the Git, pull request,
 * checks and GraphQL calls the editor makes. It refuses any write to the base branch.
 * @param {{ clientId: string, clientSecret: string, repository: string, users: Record<string, { id: number, login: string }> }} options
 */
export async function startGitHub({ clientId, clientSecret, repository, users }) {
  /** @type {Map<string, { user: { id: number, login: string }, challenge: string, redirect: string }>} */
  const codes = new Map();
  /** @type {Map<string, { id: number, login: string }>} */
  const tokens = new Map();
  /** refresh tokens, each with the access token that it replaces @type {Map<string, { user: { id: number, login: string }, token: string }>} */
  const refreshes = new Map();
  /** every token that the stub gave out @type {string[]} */
  const granted = [];
  /** @type {string[]} */
  const revoked = [];
  /** @type {{ method: string, path: string, body: any }[]} */
  const writes = [];
  /** @type {Map<string, Map<string, string>>} */
  const trees = new Map();
  /** @type {Map<string, string>} */
  const blobs = new Map();
  /** @type {Map<string, { tree: string, parents: string[], message: string }>} */
  const commits = new Map();
  /** @type {Map<string, string>} */
  const refs = new Map();
  /** @type {Map<number, any>} */
  const pulls = new Map();
  /** @type {Map<string, import('../server/github.js').CheckRun[]>} */
  const checks = new Map();
  let nextRun = 1;

  // the base branch starts with one existing post
  const files = new Map();
  const existing = 'content/posts/existing.en.md';
  blobs.set(blob('existing'), 'existing');
  files.set(existing, blob('existing'));
  const rootTree = sha();
  trees.set(rootTree, files);
  const rootCommit = sha();
  commits.set(rootCommit, { tree: rootTree, parents: [], message: 'Initial' });
  refs.set('main', rootCommit);

  const prefix = `/repos/${repository}/`;
  let nextPull = 1;

  /** @param {number} number */
  function pullView(number) {
    const pr = pulls.get(number);
    const head = pr.state === 'open' ? refs.get(pr.head.ref) ?? pr.head.sha : pr.head.sha;
    const runs = checks.get(head) ?? [];
    const passed = runs.length > 0 && runs.every((run) => run.status === 'completed' && run.conclusion === 'success');
    const main = refs.get('main') ?? '';
    const mergeable = pr.mergeable_state
      ?? (conflicts(main, head) ? 'dirty' : !isAncestor(main, head) ? 'behind' : passed ? 'clean' : 'blocked');
    return { ...pr, head: { ...pr.head, sha: head }, mergeable_state: mergeable };
  }

  /** @param {string} ancestor @param {string} commit @returns {boolean} */
  function isAncestor(ancestor, commit) {
    if (ancestor === commit) return true;
    return (commits.get(commit)?.parents ?? []).some((parent) => isAncestor(ancestor, parent));
  }

  /** @param {string} base @param {string} head */
  function mergeBase(base, head) {
    const queue = [head];
    while (queue.length) {
      const commit = /** @type {string} */ (queue.shift());
      if (isAncestor(commit, base)) return commit;
      queue.push(...(commits.get(commit)?.parents ?? []));
    }
    return '';
  }

  /** both sides changed one file differently since their merge base, as in an add/add conflict */
  function conflicts(/** @type {string} */ base, /** @type {string} */ head) {
    const tree = (/** @type {string} */ commit) => trees.get(commits.get(commit)?.tree ?? '') ?? new Map();
    const [start, left, right] = [tree(mergeBase(base, head)), tree(base), tree(head)];
    return [...new Set([...left.keys(), ...right.keys()])].some((name) =>
      left.get(name) !== start.get(name) && right.get(name) !== start.get(name) && left.get(name) !== right.get(name));
  }

  /** the files that differ between the merge base of base and head, and head, as GitHub's compare lists them */
  function compare(/** @type {string} */ base, /** @type {string} */ head) {
    const before = trees.get(commits.get(mergeBase(base, head))?.tree ?? '') ?? new Map();
    const after = trees.get(commits.get(head)?.tree ?? '') ?? new Map();
    const files = [];
    for (const [filename, id] of after) {
      if (!before.has(filename)) files.push({ filename, status: 'added', sha: id });
      else if (before.get(filename) !== id) files.push({ filename, status: 'modified', sha: id });
    }
    for (const [filename, id] of before) if (!after.has(filename)) files.push({ filename, status: 'removed', sha: id });
    return files;
  }

  /** @param {import('node:http').IncomingMessage} req */
  async function body(req) {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const text = Buffer.concat(chunks).toString('utf8');
    return text ? JSON.parse(text) : undefined;
  }

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://stub');
    const method = req.method ?? 'GET';
    let path = '';
    const json = (/** @type {number} */ status, /** @type {unknown} */ value) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(value));
      // runs before the editor can read the answer and send its next request
      if (path) stub.afterRequest?.(method, path, url.searchParams);
    };
    try {
      const data = await body(req);

      if (url.pathname === '/login/oauth/authorize') {
        // the test picks the account with ?as=<login>; a browser run uses defaultLogin
        const as = url.searchParams.get('as') ?? stub.defaultLogin;
        const user = Object.values(users).find(({ login }) => login === as);
        if (!user || url.searchParams.get('client_id') !== clientId || url.searchParams.get('code_challenge_method') !== 'S256') return json(400, {});
        const code = randomBytes(8).toString('hex');
        const redirect = /** @type {string} */ (url.searchParams.get('redirect_uri'));
        codes.set(code, { user, challenge: /** @type {string} */ (url.searchParams.get('code_challenge')), redirect });
        const target = new URL(redirect);
        target.searchParams.set('code', code);
        target.searchParams.set('state', url.searchParams.get('state') ?? '');
        res.writeHead(302, { Location: target.href });
        return res.end();
      }
      const grantTokens = (/** @type {{ id: number, login: string }} */ user) => {
        const token = `ghu_${randomBytes(12).toString('hex')}`;
        tokens.set(token, user);
        granted.push(token);
        const answer = { access_token: token, token_type: 'bearer', expires_in: 28800, scope: '' };
        if (!stub.refreshTokens) return json(200, answer);
        const refresh = `ghr_${randomBytes(12).toString('hex')}`;
        refreshes.set(refresh, { user, token });
        granted.push(refresh);
        return json(200, { ...answer, refresh_token: refresh, refresh_token_expires_in: 15897600 });
      };
      if (url.pathname === '/login/oauth/access_token' && method === 'POST' && data.grant_type === 'refresh_token') {
        const old = refreshes.get(data.refresh_token);
        if (!old || data.client_id !== clientId || data.client_secret !== clientSecret) return json(200, { error: 'bad_refresh_token' });
        // both old tokens stop working
        refreshes.delete(data.refresh_token);
        tokens.delete(old.token);
        return grantTokens(old.user);
      }
      if (url.pathname === '/login/oauth/access_token' && method === 'POST') {
        const grant = codes.get(data.code);
        codes.delete(data.code);
        const verified = grant && createHash('sha256').update(data.code_verifier ?? '').digest('base64url') === grant.challenge;
        if (!grant || !verified || data.client_id !== clientId || data.client_secret !== clientSecret || data.redirect_uri !== grant.redirect) {
          return json(200, { error: 'bad_verification_code' });
        }
        return grantTokens(grant.user);
      }
      if (url.pathname === `/applications/${clientId}/token` && method === 'DELETE') {
        if (req.headers.authorization !== `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`) return json(401, {});
        revoked.push(data.access_token);
        tokens.delete(data.access_token);
        res.writeHead(204);
        return res.end();
      }

      const user = tokens.get((req.headers.authorization ?? '').replace(/^Bearer /, ''));
      if (!user) return json(401, { message: 'Bad credentials' });
      if (url.pathname === '/user') return json(200, user);
      if (user.login !== 'owner') return json(404, { message: 'Not Found' });
      if (method !== 'GET') writes.push({ method, path: url.pathname, body: data });

      if (url.pathname === '/graphql') {
        const id = data.variables.id;
        const pr = [...pulls.values()].find((candidate) => candidate.node_id === id);
        if (!pr) return json(200, { errors: [{ message: 'Could not resolve to a node' }] });
        if (data.query.includes('disablePullRequestAutoMerge')) {
          pr.auto_merge = null;
          return json(200, { data: { disablePullRequestAutoMerge: { clientMutationId: null } } });
        }
        stub.beforeAutoMerge?.(pr.number);
        const view = pullView(pr.number);
        if (data.variables.head !== view.head.sha) return json(200, { errors: [{ message: 'Head sha does not match the expected head' }] });
        if (view.mergeable_state === 'clean') return json(200, { errors: [{ message: 'Pull request is in clean status' }] });
        pr.auto_merge = { merge_method: 'squash', head: data.variables.head };
        return json(200, { data: { enablePullRequestAutoMerge: { clientMutationId: null } } });
      }
      if (!url.pathname.startsWith(prefix)) return json(404, { message: 'Not Found' });
      path = decodeURIComponent(url.pathname.slice(prefix.length));
      stub.beforeRequest?.(method, path, url.searchParams);
      let match;

      if ((match = /^git\/ref\/heads\/(.+)$/.exec(path)) && method === 'GET') {
        const ref = refs.get(match[1]);
        return ref ? json(200, { ref: `refs/heads/${match[1]}`, object: { sha: ref } }) : json(404, { message: 'Not Found' });
      }
      if (path === 'git/refs' && method === 'POST') {
        const name = data.ref.replace(/^refs\/heads\//, '');
        if (refs.has(name)) return json(422, { message: 'Reference already exists' });
        if (name === 'main') throw new Error('Created the base branch.');
        refs.set(name, data.sha);
        return json(201, { ref: data.ref, object: { sha: data.sha } });
      }
      if ((match = /^git\/refs\/heads\/(.+)$/.exec(path)) && method === 'PATCH') {
        if (match[1] === 'main') throw new Error('Wrote to the base branch.');
        const current = refs.get(match[1]);
        if (!current) return json(422, { message: 'Reference does not exist' });
        if (!data.force && !isAncestor(current, data.sha)) return json(422, { message: 'Update is not a fast forward' });
        refs.set(match[1], data.sha);
        return json(200, { object: { sha: data.sha } });
      }
      if ((match = /^git\/commits\/([0-9a-f]+)$/.exec(path)) && method === 'GET') {
        const commit = commits.get(match[1]);
        return commit ? json(200, { sha: match[1], tree: { sha: commit.tree } }) : json(404, { message: 'Not Found' });
      }
      if (path === 'git/trees' && method === 'POST') {
        const tree = new Map(trees.get(data.base_tree));
        for (const entry of data.tree) {
          if (entry.sha === null) tree.delete(entry.path);
          else {
            const id = blob(entry.content);
            blobs.set(id, entry.content);
            tree.set(entry.path, id);
          }
        }
        const id = sha();
        trees.set(id, tree);
        return json(201, { sha: id });
      }
      if (path === 'git/commits' && method === 'POST') {
        const id = sha();
        commits.set(id, { tree: data.tree, parents: data.parents, message: data.message });
        return json(201, { sha: id });
      }
      if ((match = /^contents\/(.+)$/.exec(path)) && method === 'GET') {
        const ref = url.searchParams.get('ref') ?? 'main';
        const head = refs.get(ref) ?? (commits.has(ref) ? ref : undefined);
        const id = head && trees.get(commits.get(head)?.tree ?? '')?.get(match[1]);
        if (!id) return json(404, { message: 'Not Found' });
        return json(200, { type: 'file', path: match[1], sha: id, encoding: 'base64', content: Buffer.from(blobs.get(id) ?? '', 'utf8').toString('base64') });
      }
      if (path === 'pulls' && method === 'GET') {
        const head = url.searchParams.get('head') ?? '';
        return json(200, [...pulls.keys()].map(pullView).filter((pr) =>
          pr.state === 'open' && `${repository.split('/')[0]}:${pr.head.ref}` === head && pr.base.ref === url.searchParams.get('base')));
      }
      if (path === 'pulls' && method === 'POST') {
        if (isAncestor(refs.get(data.head) ?? '', refs.get(data.base) ?? '')) {
          return json(422, { message: `No commits between ${data.base} and ${data.head}` });
        }
        const number = nextPull++;
        pulls.set(number, {
          number, node_id: `PR_${number}`, html_url: `https://github.test/${repository}/pull/${number}`, state: 'open', merged: false,
          title: data.title, body: data.body, head: { ref: data.head, sha: refs.get(data.head) }, base: { ref: data.base }, auto_merge: null,
        });
        return json(201, pullView(number));
      }
      if ((match = /^pulls\/(\d+)$/.exec(path))) {
        const number = Number(match[1]);
        if (!pulls.has(number)) return json(404, { message: 'Not Found' });
        if (method === 'PATCH') pulls.get(number).title = data.title;
        return json(200, pullView(number));
      }
      if ((match = /^pulls\/(\d+)\/update-branch$/.exec(path)) && method === 'PUT') {
        const pr = pulls.get(Number(match[1]));
        const head = refs.get(pr.head.ref) ?? '';
        if (data.expected_head_sha !== head) return json(422, { message: 'expected head sha mismatch' });
        const main = refs.get('main') ?? '';
        if (conflicts(main, head)) return json(422, { message: 'merge conflict between base and head' });
        const merged = new Map([...trees.get(commits.get(main)?.tree ?? '') ?? [], ...trees.get(commits.get(head)?.tree ?? '') ?? []]);
        const tree = sha();
        trees.set(tree, merged);
        const id = sha();
        commits.set(id, { tree, parents: [head, main], message: 'Merge main' });
        refs.set(pr.head.ref, id);
        return json(202, { message: 'Updating pull request branch.' });
      }
      if ((match = /^pulls\/(\d+)\/merge$/.exec(path)) && method === 'PUT') {
        if (data.sha !== pullView(Number(match[1])).head.sha) return json(409, { message: 'Head branch was modified' });
        return json(200, stub.merge(Number(match[1])));
      }
      if ((match = /^compare\/([^.]+)\.\.\.([0-9a-f]+)$/.exec(path)) && method === 'GET') {
        return json(200, { files: compare(refs.get(match[1]) ?? match[1], match[2]) });
      }
      if ((match = /^commits\/([0-9a-f]+)\/check-runs$/.exec(path)) && method === 'GET') {
        const runs = checks.get(match[1]) ?? [];
        return json(200, { total_count: runs.length, check_runs: runs });
      }
      return json(404, { message: 'Not Found' });
    } catch (error) {
      stub.errors.push(error);
      json(500, { message: String(error) });
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
  const address = /** @type {import('node:net').AddressInfo} */ (server.address());

  const stub = {
    url: `http://127.0.0.1:${address.port}`,
    /** @type {string | undefined} */
    defaultLogin: undefined,
    /** @type {unknown[]} */
    errors: [],
    /** @type {((number: number) => void) | undefined} runs before GitHub enables auto-merge */
    beforeAutoMerge: undefined,
    /** @type {((method: string, path: string, query: URLSearchParams) => void) | undefined} runs before a repository request */
    beforeRequest: undefined,
    /** @type {((method: string, path: string, query: URLSearchParams) => void) | undefined} runs after a repository answer */
    afterRequest: undefined,
    /** whether a sign-in also gives a refresh token */
    refreshTokens: true,
    tokens, refreshes, granted, revoked, writes, refs, pulls, checks, blobs, commits, trees, existing,
    /** @param {string} branch @param {string} path */
    file(branch, path) {
      const id = trees.get(commits.get(refs.get(branch) ?? '')?.tree ?? '')?.get(path);
      return id === undefined ? undefined : blobs.get(id);
    },
    /** @param {number} number squash-merges the pull request into main */
    merge(number) {
      const pr = pullView(number);
      const tree = commits.get(pr.head.sha)?.tree ?? '';
      const id = sha();
      commits.set(id, { tree, parents: [refs.get('main') ?? ''], message: pr.title });
      refs.set('main', id);
      Object.assign(pulls.get(number), { head: pr.head, state: 'closed', merged: true, merged_at: new Date().toISOString(), merge_commit_sha: id });
      return { merged: true, sha: id };
    },
    /**
     * Adds a check run to a commit, by default from GitHub Actions.
     * @param {string} commit @param {string} name @param {string} status @param {string | null} [conclusion] @param {string} [app]
     */
    check(commit, name, status, conclusion = null, app = 'github-actions') {
      const id = nextRun++;
      const run = { id, name, status, conclusion, html_url: `https://github.test/run/${id}`, app: { slug: app } };
      checks.set(commit, [...(checks.get(commit) ?? []), run]);
      return run;
    },
    /** pushes a commit that someone else made to a branch; null deletes a file @param {string} branch @param {Record<string, string | null>} files */
    push(branch, files) {
      const head = refs.get(branch) ?? '';
      const tree = new Map(trees.get(commits.get(head)?.tree ?? ''));
      for (const [path, content] of Object.entries(files)) {
        if (content === null) {
          tree.delete(path);
          continue;
        }
        blobs.set(blob(content), content);
        tree.set(path, blob(content));
      }
      const treeId = sha();
      trees.set(treeId, tree);
      const id = sha();
      commits.set(id, { tree: treeId, parents: [head], message: 'Foreign change' });
      refs.set(branch, id);
      return id;
    },
    /** advances main with an unrelated commit, so open branches fall behind */
    advanceMain() {
      const main = refs.get('main') ?? '';
      const id = sha();
      commits.set(id, { tree: commits.get(main)?.tree ?? '', parents: [main], message: 'Unrelated' });
      refs.set('main', id);
    },
    close: () => new Promise((resolve) => server.close(() => resolve(undefined))),
  };
  return stub;
}
