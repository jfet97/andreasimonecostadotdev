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
digest, as two services with the same settings and state:

- `comments`, the public server behind the same Traefik network as the site.
- `comments-bootstrap`, for imports and restores only. It has no network at all and an admin
  password, so it can replace the comments while nothing outside the server can reach it.

Both open the same database, which one server at a time can hold, so never start one while the
other runs. Each starts the server binary directly as user 1001 with a read-only root file system
and no capabilities. The image's own entrypoint is skipped: it needs root only to change file owners
and to write `REMARK_URL` into the widget files, and the server fills that in as it serves them. All
state is in one directory mounted at `/srv/var`: the database, avatars and a daily backup of the
last ten days.

Remark42 reads its secrets from its environment only. Compose mounts the settings file read-only at
`/run/secrets/comments_settings`, and a short launcher in the Compose file passes its values to the
server process alone, so `docker inspect` and the command lines never show them. The launcher stops
on any name it does not know, so the settings file cannot set an admin password. The bootstrap
service makes a new random admin password at each start and keeps it in the container's private
`/tmp`, where it ends with the container.

Prepare, outside the repository:

1. A GitHub OAuth App used only for comments. Homepage URL: `https://andreasimonecosta.dev`.
   Authorization callback URL: `https://<comments host>/auth/github/callback`. Remark42 builds the
   callback from `REMARK_URL`, so the host must match `COMMENTS_HOST` exactly.
2. A DNS record for the comments host that points to the same address as the blog, such as a
   DNS-only CNAME to the apex, which the address updater already keeps current.
3. A state directory owned by `1001:1001` with mode `700`.
4. A settings file outside the state directory, which root writes and then gives to the server's
   user alone with `chown 1001:1001` and `chmod 400`:

   ```sh
   SECRET=<output of: openssl rand -hex 32>
   AUTH_GITHUB_CID=<OAuth App client ID>
   AUTH_GITHUB_CSEC=<OAuth App client secret>
   ADMIN_SHARED_ID=github_<sha1 of "gid:" and the owner's numeric GitHub ID>
   ```

   One `NAME=value` per line, without quotes. Make the admin ID with
   `printf 'gid:%s' "$(gh api users/<login> --jq .id)" | shasum -a 1 | cut -c1-40`. A new `SECRET`
   signs everyone out. Optional: `TRUSTED_PROXY` with the proxy network's address range, so the
   server takes forwarded client addresses only from the proxy; `ADMIN_SHARED_EMAIL` for the public
   admin address that receives data deletion requests, `admin@<comments host>` by default. Keep a
   copy of this file in a password manager, never with the comment backups.

The commands below use these settings:

```sh
export COMMENTS_HOST=<comments host> SITE_HOST=andreasimonecosta.dev
export COMMENTS_STATE_DIR=<state directory> COMMENTS_SETTINGS_FILE=<settings file>
dc() { docker compose --project-name personal-comments -f compose.comments.yaml "$@"; }
```

Before an upgrade, read the release notes, take a backup (see Recovery) and change the tag and the
digest together.

## Import the Utterances comments

Import before the public server starts for the first time. An import deletes every comment of the
site first, so it runs on the bootstrap server.

1. Export the discussions into a private directory. It holds commenters' names and texts, so keep
   it out of the repository and delete it after the switch.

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
   conversion. The report gives the number of comments per page; `githubCounter` marks an issue
   whose GitHub counter still counts deleted comments.

3. Start the bootstrap server, import, and stop it again:

   ```sh
   dc up -d --wait comments-bootstrap
   node scripts/comments/import-remark42.mjs --file remark42-import.jsonl
   dc rm -sf comments-bootstrap
   ```

   Run the import where Node.js, this repository and `docker` for the server are at hand: on the
   server, or on another machine with `DOCKER_HOST=ssh://<user>@<server>`. It reaches the server
   only through `docker exec`, with curl inside the container calling the API on loopback.
   It refuses a file that is not a backup of the site with at least one comment and each ID once,
   and a site that holds a comment no import made, that is one whose ID does not start with `gh-`.
   It also stops when the server's export of the site is anything but such a backup, before it
   changes anything. Then it imports, waits for the import, and checks every comment ID and the
   count of every thread. It exits with status 0 only when all of them match.

4. Start the public server and check it. The count of an imported article must match the report:

   ```sh
   dc up -d --wait comments
   curl -fsS "https://$COMMENTS_HOST/api/v1/config?site=andreasimonecosta"  # auth_providers: ["github"]
   curl -fsS --get --data-urlencode site=andreasimonecosta \
     --data-urlencode url=<canonical article URL> "https://$COMMENTS_HOST/api/v1/count"
   ```

## Switch

1. Right before the switch, export and convert again into a new directory and compare the result
   with `cmp` against the imported file. If they differ, the discussions changed on GitHub: run
   `dc stop comments`, import the new file as in step 3 above, then `dc up -d --wait comments`.
   The import refuses if someone wrote a comment on the server in the meantime; look at it before
   going on.
2. Set the repository variable `PUBLIC_COMMENTS_PROVIDER` to `remark42` and run the publish
   workflow. Comments added on GitHub after the comparison are not carried over, so do not wait
   between the two steps.
3. Open an article, show the comments, sign in with GitHub, and post and delete a test comment.
   Then delete the export files. The Utterances issues stay on GitHub as they are.

## Recovery

- **The import check fails:** keep Utterances and leave the public server stopped. The site holds
  only imported comments, so fix the cause and import again.
- **A problem after the switch:** set `PUBLIC_COMMENTS_PROVIDER` back to `utterances` and publish
  again. Comments written on Remark42 in the meantime stay in its store and come back with the next
  switch.
- **Lost or damaged comments:** restore a backup from the state directory's `backup` folder, with
  the public server stopped so that no one writes during the restore:

  ```sh
  dc stop comments
  cp -a <state directory> <state directory>.before
  dc up -d --wait comments-bootstrap
  node scripts/comments/import-remark42.mjs --replace --file backup-andreasimonecosta-<YYYYMMDD>.gz
  dc rm -sf comments-bootstrap
  dc up -d --wait comments
  ```

  `--replace` lets the restore delete comments that no import made. The server restores in the
  background; the tool waits for it and checks every comment ID and the count of every thread, as
  for the import. If the check fails, stop the bootstrap server, put the `.before` copy in place of
  the state directory and start `comments` again. Do not use `remark42 restore`: it returns as soon
  as the server accepts the file, before the restore has run.

Copy the `backup` folder off the server regularly. The backups hold commenters' data and no secrets,
as the settings file is outside the state directory. A copy of the whole state directory, made while
both services are stopped, also keeps the avatars. Never restore into a site whose comments you
want to keep; Remark42's restore documentation shows how to combine backups.

## Settings

- `PREMODERATION=none`: comments appear at once, as with Utterances. Remark42's default, `links`,
  holds comments with links until the admin approves them in the widget, and no notification would
  announce them.
- `IMAGE_DISABLE=true`: readers cannot upload images to the server, and images in new comments are
  removed. Imported comments keep theirs.

## Rehearse locally

Create a local `traefik-net` network and an override file that publishes the public server on
loopback:

```yaml
services:
  comments:
    environment:
      REMARK_URL: http://localhost:8081
      ALLOWED_HOSTS: "'self',http://localhost:4321"
    ports:
      - 127.0.0.1:8081:8080
```

Use any values in a scratch settings file and add `-f <override file>` to `dc`. Import with the
bootstrap server as above, start `comments`, then build and preview the site with
`PUBLIC_COMMENTS_PROVIDER=remark42 PUBLIC_REMARK42_URL=http://localhost:8081`.
