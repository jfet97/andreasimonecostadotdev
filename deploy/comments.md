# Article comments with Remark42

Articles load comments only after the reader clicks **Show comments**. Anyone can read them; posting
needs a GitHub account. Anonymous and email sign-in are off.

The build variable `PUBLIC_COMMENTS_PROVIDER` chooses the provider for every article:

| Value | Comments |
| --- | --- |
| unset or `utterances` | Utterances, from the `jfet97/blog-comments` issues (the current setup) |
| `remark42` | the Remark42 server at `PUBLIC_REMARK42_URL`, by default `https://comments.andreasimonecosta.dev` |

Keep Utterances until the server runs and the import below has passed. The CI workflows read both
values from repository variables of the same names, and the smoke test checks that the built articles
use the chosen provider.

Remark42 runs on its own subdomain of the blog's domain. Its widget then runs in a separate origin
from the blog, and the reader's sign-in is a same-site cookie, which browsers keep even when they
block third-party cookies.

## Server

[compose.comments.yaml](compose.comments.yaml) runs Remark42 v1.19.0, pinned to its multi-platform
digest, behind the same Traefik network as the site. The container starts the server binary directly
as user 1001 with a read-only root file system and no capabilities. The image's own entrypoint is
skipped: it needs root only to change file owners and to write `REMARK_URL` into the widget files,
and the server fills that in as it serves them. All state is in one directory mounted at `/srv/var`:
the database, avatars and a daily backup of the last ten days.

Prepare, outside the repository:

1. A GitHub OAuth App used only for comments. Homepage URL: `https://andreasimonecosta.dev`.
   Authorization callback URL: `https://<comments host>/auth/github/callback`. Remark42 builds the
   callback from `REMARK_URL`, so the host must match `COMMENTS_HOST` exactly.
2. A DNS record for the comments host that points to the same address as the blog, such as a
   DNS-only CNAME to the apex, which the address updater already keeps current.
3. A state directory owned by `1001:1001` with mode `700`.
4. A settings file with mode `600`:

   ```sh
   SECRET=<output of: openssl rand -hex 32>
   AUTH_GITHUB_CID=<OAuth App client ID>
   AUTH_GITHUB_CSEC=<OAuth App client secret>
   ADMIN_SHARED_ID=github_<sha1 of "gid:" and the owner's numeric GitHub ID>
   ```

   Make the admin ID with
   `printf 'gid:%s' "$(gh api users/<login> --jq .id)" | shasum -a 1 | cut -c1-40`. A new `SECRET`
   signs everyone out. Optional: `TRUSTED_PROXY` with the proxy network's address range, so the
   server takes forwarded client addresses only from the proxy; `ADMIN_SHARED_EMAIL` for the public
   admin address that receives data deletion requests, `admin@<comments host>` by default.

Start it and check it:

```sh
export COMMENTS_HOST=<comments host> SITE_HOST=andreasimonecosta.dev
export COMMENTS_STATE_DIR=<state directory> COMMENTS_ENV_FILE=<settings file>
docker compose --project-name personal-comments -f compose.comments.yaml up -d --wait
curl -fsS "https://$COMMENTS_HOST/api/v1/config?site=andreasimonecosta"  # auth_providers: ["github"]
```

Before an upgrade, read the release notes, take a backup (see Recovery) and change the tag and the
digest together.

## Import the Utterances comments

Import once, before the switch. An import deletes every comment of the site first, so it may only
run while no page loads Remark42 and the site holds no comments.

1. Export the discussions into a private directory. It holds commenters' names and texts, so keep
   it out of the repository and delete it afterwards.

   ```sh
   gh api --paginate --slurp -H 'Accept: application/vnd.github.full+json' \
     'repos/jfet97/blog-comments/issues?state=all&per_page=100' > issues.json
   gh api --paginate --slurp -H 'Accept: application/vnd.github.full+json' \
     'repos/jfet97/blog-comments/issues/comments?per_page=100' > comments.json
   ```

2. Run `npm run build`, then convert:

   ```sh
   node scripts/comments/utterances-to-remark42.mjs \
     --issues issues.json --comments comments.json --dist dist --out remark42-import.jsonl
   ```

   Each GitHub comment becomes one Remark42 comment with the ID `gh-<GitHub comment ID>` and its
   creation time. The text is GitHub's rendered HTML, which Remark42 sanitizes again, and the
   original Markdown is kept beside it. The author keeps their GitHub login and avatar under the user
   ID Remark42 v1.19 gives their GitHub account, so they own these comments when they sign in. A
   deleted account becomes `ghost`, with an ID no sign-in can take. Each thread is the article's
   canonical address, percent-encoded and with its trailing slash, which is what the widget asks
   for. Only issues opened by `utterances-bot` count: the comments of any other issue are left out
   and listed under `skipped`. Two issues for one page, or a page missing from the build, stop the
   conversion. The report gives the number
   of comments per page; `githubCounter` marks an issue whose GitHub counter still counts deleted
   comments.

3. Add `ADMIN_PASSWD=<output of: openssl rand -hex 24>` to the settings file and run the `up`
   command again.
4. Import:

   ```sh
   ADMIN_PASSWD=<password> node scripts/comments/import-remark42.mjs \
     --server "https://$COMMENTS_HOST" --file remark42-import.jsonl
   ```

   It refuses a site that holds any comment, then imports, waits for the import, and checks every
   comment ID and the count of every thread. It exits with status 0 only when all of them match.

5. Remove `ADMIN_PASSWD` from the settings file, run `up` again and delete the export files.

## Switch

Set the repository variable `PUBLIC_COMMENTS_PROVIDER` to `remark42` and run the publish workflow.
Then open an article, show the comments, sign in with GitHub, and post and delete a test comment.
The Utterances issues stay on GitHub as they are.

## Recovery

- **The import check fails:** keep Utterances. The site had no comments, so stop the container, move
  the state directory aside, create an empty one and import again.
- **A problem after the switch:** set `PUBLIC_COMMENTS_PROVIDER` back to `utterances` and publish
  again. Comments written on Remark42 in the meantime stay in its store and come back with the next
  switch.
- **Lost or damaged comments:** with `ADMIN_PASSWD` set as for the import, take a backup of the
  current state, then restore an earlier one. A restore replaces all comments of the site with the
  backup's.

  ```sh
  dc() { docker compose --project-name personal-comments -f compose.comments.yaml "$@"; }
  dc exec comments /srv/remark42 backup --url=http://127.0.0.1:8080 -s andreasimonecosta
  dc exec comments /srv/remark42 restore --url=http://127.0.0.1:8080 -s andreasimonecosta \
    -f backup-andreasimonecosta-<YYYYMMDD>.gz
  ```

Copy the state directory's `backup` folder off the server regularly. Never import or restore into a
site whose comments you want to keep; Remark42's restore documentation shows how to combine backups.

## Settings

- `PREMODERATION=none`: comments appear at once, as with Utterances. Remark42's default, `links`,
  holds comments with links until the admin approves them in the widget, and no notification would
  announce them.
- `IMAGE_DISABLE=true`: readers cannot upload images to the server, and images in new comments are
  removed. Imported comments keep theirs.

## Rehearse locally

Create a local `traefik-net` network and an override file that publishes the server on loopback:

```yaml
services:
  comments:
    environment:
      REMARK_URL: http://localhost:8081
      ALLOWED_HOSTS: "'self',http://localhost:4321"
    ports:
      - 127.0.0.1:8081:8080
```

Use any values for the OAuth client in a scratch settings file, start the server with both Compose
files, import as above with `--server http://localhost:8081`, then build and preview the site with
`PUBLIC_COMMENTS_PROVIDER=remark42 PUBLIC_REMARK42_URL=http://localhost:8081`.
