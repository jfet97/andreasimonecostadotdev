/*
 * Converts the Utterances discussions (issues and issue comments of the comments repository, as the
 * GitHub REST API returns them with the application/vnd.github.full+json media type) into a Remark42
 * v1.19 native backup. It reads local files only; deploy/comments.md shows how to make them.
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

/*
 * Remark42 v1.19 makes a GitHub user's ID from the numeric account ID, which GitHub never gives to
 * another account (go-pkgz/auth v2.7.0 with GithubNumericID). The author signs in to that same ID.
 */
export const githubUserId = (accountId) => `github_${createHash('sha1').update(`gid:${accountId}`).digest('hex')}`;

// a provider ID is a hash in hexadecimal, so no sign-in can claim the comments of deleted accounts
export const ghost = { name: 'ghost', id: 'github_ghost', picture: '' };

// the Utterances "pathname" term is the page path without its leading slash
export function threadUrl(origin, term) {
  const url = new URL(`/${decodeURI(term).replace(/^\/+/, '')}`, origin);
  if (url.origin !== new URL(origin).origin || url.search || url.hash) throw new Error(`unexpected page path: ${term}`);
  if (!url.pathname.endsWith('/')) url.pathname += '/';
  return url.href;
}

const author = (user) => !user || user.login === 'ghost'
  ? { ...ghost }
  : { name: user.login, id: githubUserId(user.id), picture: user.avatar_url ?? '' };

/*
 * Returns the backup's metadata line and comment records, oldest first, and a report to check the
 * import against. Only the issues Utterances opened hold page discussions; anyone can open other
 * issues in the repository, so their comments are left out and reported. Two discussions for one
 * page, or comments of a page pageExists() does not find, stop the conversion.
 */
export function convert({ issues, comments, site, origin, pageExists }) {
  const threads = new Map();
  const skipped = new Map();
  for (const issue of issues.filter((issue) => !issue.pull_request)) {
    if (issue.user?.login !== 'utterances-bot') {
      skipped.set(issue.number, { issue: issue.number, comments: 0 });
      continue;
    }
    const url = threadUrl(origin, issue.title);
    const twin = [...threads].find(([, thread]) => thread.url === url);
    if (twin) throw new Error(`issues ${twin[0]} and ${issue.number} both hold the discussion of ${url}`);
    threads.set(issue.number, { url, counter: issue.comments, count: 0 });
  }
  const missing = new Set();
  const records = comments.flatMap((comment) => {
    const number = Number(comment.issue_url.split('/').pop());
    if (skipped.has(number)) {
      skipped.get(number).comments++;
      return [];
    }
    const thread = threads.get(number);
    if (!thread) throw new Error(`comment ${comment.id} belongs to issue ${number}, which is not in the export`);
    if (typeof comment.body_html !== 'string') throw new Error('export the comments with the application/vnd.github.full+json media type');
    if (!pageExists(new URL(thread.url).pathname)) missing.add(thread.url);
    thread.count++;
    return [{
      id: `gh-${comment.id}`,
      pid: '',
      text: comment.body_html,
      orig: comment.body ?? '',
      user: author(comment.user),
      locator: { site, url: thread.url },
      time: comment.created_at,
    }];
  });
  if (missing.size) throw new Error(`no page in the site build for ${[...missing].join(', ')}`);
  records.sort((a, b) => Date.parse(a.time) - Date.parse(b.time) || a.id.localeCompare(b.id));
  const report = [...threads].filter(([, { count }]) => count > 0)
    .map(([issue, { url, count, counter }]) => ({ issue, url, comments: count, ...(counter !== count && { githubCounter: counter }) }));
  return { meta: { version: 1, site, users: [], posts: [] }, records, report, skipped: [...skipped.values()] };
}

export const serialize = ({ meta, records }) => [meta, ...records].map((line) => JSON.stringify(line)).join('\n') + '\n';

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({
    options: {
      issues: { type: 'string' },
      comments: { type: 'string' },
      dist: { type: 'string' },
      out: { type: 'string' },
      site: { type: 'string', default: 'andreasimonecosta' },
      origin: { type: 'string', default: 'https://andreasimonecosta.dev' },
    },
  });
  if (!values.issues || !values.comments || !values.dist || !values.out) {
    console.error('Usage: utterances-to-remark42.mjs --issues FILE --comments FILE --dist DIR --out FILE [--site ID] [--origin URL]');
    process.exit(2);
  }
  // gh api --paginate --slurp writes one array per page
  const read = (file) => JSON.parse(readFileSync(file, 'utf8')).flat();
  const result = convert({
    issues: read(values.issues),
    comments: read(values.comments),
    site: values.site,
    origin: values.origin,
    pageExists: (path) => existsSync(join(values.dist, decodeURIComponent(path), 'index.html')),
  });
  // the backup holds commenters' data: never overwrite a file and keep it private to its owner
  writeFileSync(values.out, serialize(result), { flag: 'wx', mode: 0o600 });
  console.log(JSON.stringify({ site: values.site, comments: result.records.length, threads: result.report, skipped: result.skipped }, null, 2));
}
