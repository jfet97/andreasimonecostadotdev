# Site editor

A private, browser-based editor for articles. It runs on its own origin, such
as `https://editor.example.com/editor/`, apart from the public site and its
comment scripts. The site's own `/editor/` address only redirects there. The
site owner signs in with GitHub, writes Markdown drafts that stay on the
editor's server, previews them with the site's own article page, and publishes
them as a pull request. The protected `main` branch, its required check and the
existing publish workflow decide when an article goes live. The editor never
writes to `main`.

```
editor origin ──> reverse proxy ──> editor container (Node, no framework)
                       │                ├─ drafts and encrypted sessions: files on a private volume
                       │                ├─ preview: child process, site's Astro build
                       │                └─ GitHub API: owner's user token, from the session
site origin ─────────> └──> static site container (unchanged); /editor/ redirects
```

| Path | Content |
| --- | --- |
| `server/` | HTTP server: sign-in, sessions, drafts, preview, publishing. |
| `app/` | The editor page, its script and style. Only `colors.js` has a build step: `npm run build:editor`, which the image and the tests run. |
| `preview/` | Astro project that renders one draft with `src/components/Article.astro`. |
| `backup/` | The optional backup of the drafts to a private GitHub repository, and GitHub's SSH host keys. |
| `test/` | Regression tests with a fake GitHub. Run `npm run build`, then `npm run test:editor`: the header test serves the built site. |

## How it works

**Sign-in.** The editor uses a GitHub App's user authorization (OAuth with
`state` and PKCE). After GitHub returns, the editor reads the account's numeric
ID and compares it with `EDITOR_OWNER_ID`. Any other account gets a 403 page,
and the editor revokes its token at once. A session is an opaque random ID in a
`__Host-` cookie (`HttpOnly`, `Secure`, `SameSite=Strict`) on the editor's
origin only. Signing out expires only the editor's own cookies. Every route
except the sign-in and sign-out pages, the session hint and `/healthz` refuses
requests without a session, including the preview and its assets. The editor
refuses requests for any host other than the one in `EDITOR_PUBLIC_ORIGIN`, and
requests that other sites start, except links to its sign-in and sign-out pages
and the session hint below.

**Sessions.** A session ends thirty days after its last use. Its GitHub token
lasts eight hours, so the editor renews it with the refresh token that GitHub
gives at sign-in, at the first request in its last ten minutes or later. Each
refresh token works once and comes with the next one. When GitHub does not
answer, the old token works until its end, and then the session waits for a
renewal. If GitHub did renew the token but its answer got lost, the old tokens
no longer work, and a new sign-in is needed. Without a refresh token, because
the App's tokens do not expire or the session is older than this renewal, a
session has a fixed end: a minute before its token's, and eight hours after the
sign-in at most. The question of the public site's header whether the owner is
signed in does not count as use.

To keep the owner signed in through a restart or a new container, the editor
stores the session IDs and their GitHub tokens in one file, `sessions` in
`EDITOR_DATA_DIR` (mode 0600), encrypted and authenticated with AES-256-GCM. The
key is never stored: the editor derives it (HKDF-SHA256) from the App's client
secret, for this purpose and for the configured App, owner, editor origin and
GitHub origins. If one of them changes, or the file is damaged, everyone must
sign in again, and the editor deletes the file. Someone who can read both the
volume and the secret file can read the sessions.

A session ends at once when the owner signs out, its time is over or GitHub
refuses its token, also in the file on disk. If the new file cannot be written,
the editor deletes the old one, so a restart signs everyone out. If that fails
too, signing out, or the request whose token GitHub refused, answers with an
error that says so. The editor deletes only its own files: a folder in the place
of one stays, and the log reports the failed save.

After a restart, a saved session opens nothing, not even a draft, until GitHub
has accepted its token once. When GitHub does not answer, the editor says so and
asks again at the next request. An old file that stayed on the disk is therefore
useless once GitHub refuses the token. Signing out asks GitHub to revoke it, but
does not check that this worked: if it did not, the token stays valid until it
expires. Signing out never waits for GitHub to confirm the session. A sign-in
that has not finished is held only in memory, so it must start again after a
restart.

**Drafts.** Each draft is a JSON file in `EDITOR_DATA_DIR` (folder mode 0700,
file mode 0600). Saves carry a revision number, so two tabs cannot overwrite
each other. When a save fails, for example because the session ended, the text
stays in the page: the editor asks before it leaves the draft or signs out, and
after a new sign-in in another tab, coming back to the page saves it. A draft
stays after publication, so later edits update the same article. Its first
submission fixes the slug and language, and so the article's file.

**Colors while writing.** The text area is transparent and lies on a copy of its
text, which `app/colors.js` colors with Shiki: Markdown, Mermaid, and code in the
site's themes. Grammars of other code languages come from the server when a
draft first uses them. The copy scrolls with the text area and must wrap exactly
like it, so both share their font, padding, white space and width. Until the colors
load, or if they cannot, the text area works as a plain one.

**Preview.** The editor writes the draft as a plain `.md` file and runs
`preview/build.js` in a child process. The child gets the file and a minimal
environment: no token, secret or session. It builds with the site's Markdown
settings, Shiki themes and Mermaid renderer, then renders `Article.astro` with
the site's layout and styles. The editor shows the result in an iframe with
`sandbox="allow-same-origin"` and a CSP that forbids scripts. Images with a
root-relative address, such as covers and images in the text, are on the public
site, not in the editor: the preview page loads them from `EDITOR_SITE_ORIGIN`,
which its CSP allows. The article file does not change. MDX is not supported:
drafts are Markdown only.

**Publishing.** Publish commits `content/posts/<slug>.<lang>.md` to a branch
named `editor/<draft>-<n>`, opens or updates a pull request against `main`, and
asks GitHub to merge it (squash) when the required checks pass. Before that, it
checks that the pull request still merges that branch into `main` and changes
only this article, to the content it wrote; auto-merge is bound to that head
commit. A file that is already on `main` is replaced only by a draft that
published it or opened it from the published list, and only while `main` still
has the version (Git blob ID) that the draft read or last submitted. Before it
commits, the branch must still have the file as the editor left it: its last
commit there, or the version that the branch started from. A change that someone
pushed to the branch is never replaced: Publish is refused and auto-merge is
turned off. If GitHub reports the pull request ready, the editor merges it
only when the `Verify site` job from GitHub Actions passed on the same head.
The editor shows the state of that job, a branch behind `main`, conflicts, the
merge and the result of the `publish` job. Publishing again is safe: the editor
reuses the open pull request, skips unchanged commits and opens no pull request
when nothing changed since the last merge. After the merge, the existing
workflow builds the site image and the server pulls it as before.

**Published articles.** The list page also shows the articles the site
publishes, in both languages, with links to their pages. The site build writes
their titles, dates, languages, paths and file names to `/posts.json`, from the
same published articles as its pages and feeds. The editor reads only that
file, on `EDITOR_SITE_ORIGIN`, with a time and size limit and without following
redirects, and links only to pages on that origin. If the site cannot be
reached, the list says so and offers a retry; drafts keep working.

**Which list.** A draft that edits a published article, or that the editor has
seen published, belongs to the article's row in the site's list, matched by file
and language. The row shows what is not published yet, such as "Unpublished
changes", with a Resume link for each such draft, so a draft that became
outdated stays within reach next to a newer one.
A draft without changes, such as an article that was only opened, shows nothing:
it stays stored, and Edit opens it again while `main` has the same version.
Once `main` has another version, for example after a pull request made outside
the editor, such a draft is only a copy of an old version that Publish refuses
as stale. If it has no open pull request either, Edit deletes it, and the
published list deletes the copies of a file that `main` no longer has, such as
an article renamed outside the editor. Its text is in the history of `main`. To
tell, the editor compares the file that the draft would publish with the blob ID
it recorded: the one in its open pull request, or else the one in its last merge
commit, or the one it read. If someone changed the file in the pull request on
GitHub before it merged, the draft's own text is therefore still an unpublished
change. Without a confirmed blob ID, the row says "Possible unpublished
changes"; for an article that an older editor published, opening the draft once
looks for it in the merge. Drafts lists all the others: any draft whose
article the site does not list, or while the site's list cannot be loaded, and
new drafts. A submitted new draft already has a file, but it stays in Drafts
until the editor records its merge: the file alone does not show that the
article on the site came from this draft, since someone else can add an article
with the same file name to `main`.

**Merges while the editor is closed.** Before the editor lists the drafts, it
asks GitHub about each draft with an open pull request, and only those, and
records whether the pull request merged or closed. So an article that merged
after its draft was left is in its published row on the next visit, as soon as
the site lists it. The check has three seconds for all drafts together. If
GitHub does not answer in that time, or a pull request no longer merges its
draft, the list shows the last recorded state; the next visit asks again, and
opening the draft shows the reason. A list that is already open does not update
by itself.

**Editing published articles.** Each Markdown article in the list has an Edit
button. The editor accepts only a file name that the site's current
`/posts.json` lists: a `.md` name in `content/posts`, with no folder. It reads
that file from the newest `main` commit, checks that its language and address
match the site, and starts a private draft with it, or opens the draft that
already edits that version or has an open pull request for this article. Before
it chooses, it records whether GitHub merged or closed each pull request for the
file. The draft records the file's path, the commit and
blob ID it read, and the file itself. The file name, slug and language stay
fixed, so the address and the comments stay with the article. Publish changes
only the front matter lines of the details that changed, adds new details at
the end, and keeps every other line (such as `author`, `featuredImage` and
`images`) and an unchanged text byte for byte; it reads the result back to check
this. The editor refuses front matter it cannot rewrite safely: it accepts one
`key: value` pair per line, with a JSON string, a JSON list of strings, `true`,
`false` or one word, which YAML reads as JSON does. MDX articles only open on
the site. The pull request may only modify that file. If `main` has another
version than the one the draft read or last submitted, for example after an edit
on GitHub, also in the draft's own pull request, Publish is refused and
auto-merge is turned off; the draft keeps its text, and Edit starts a new draft
from the current version. A draft that an older editor published has no recorded
version: the editor takes it from the recorded merge commit, which must have the
same file as the merged pull request's head, and never from `main` as it is now.
If it cannot confirm that version, Publish is refused in the same way. Opening,
saving and previewing never write to GitHub.

**The site's header.** When the site is built with `PUBLIC_EDITOR_ORIGIN`, the
editor's origin, each page asks the editor whether the owner is signed in in
this browser, with a credentialed GET of `/editor/api/session-hint`. The editor
answers `{"signedIn": true}` or `{"signedIn": false}` and nothing else, and lets
only `EDITOR_SITE_ORIGIN` read it (CORS for that exact origin, `Vary: Origin`,
`no-store`). It refuses other origins, other methods, preflights and requests
that are not a script's fetch, without CORS headers, and it never sets a
cookie. The session cookie stays on the editor's host, so the site's scripts,
comment scripts included, learn only that answer. A page shows Sign in first and
switches only on a clear yes; an error, a timeout or any other answer keeps
Sign in, and a page restored from the back-forward cache asks again. For the
owner, every page shows Editor and Sign out (Esci in Italian) instead, and the
page of a published Markdown article also shows Edit (Modifica). Editor opens
the list page through the site's `/editor/` redirect, as Sign in does.
Edit opens `/editor/#/edit?path=<address of the article>`: the editor accepts
only an address that the site's current `/posts.json` lists, for a `.md` file,
and opens the same draft as the Edit button of the list. Sign out opens
`/editor/auth/signout`, which asks first; only its form, a same-origin POST,
ends the session, and the editor then returns to that page of the site, or to
its homepage for any other address. The drafts stay. In the other direction,
Back to site in the editor's header opens the homepage of `EDITOR_SITE_ORIGIN`.

## Provision

These steps need the site owner's GitHub account, the site's DNS and access to
the server that runs the site. They use placeholders: `SITE_HOST` is the site's
hostname and `EDITOR_HOSTNAME` the editor's own, such as `editor.example.com`.
Keep the real values out of the repository.

1. **Point `EDITOR_HOSTNAME` at the server** with a DNS record, as for the site.
   The reverse proxy gets its certificate like the site's.
2. **Create a GitHub App** in the owner's account settings (Developer settings,
   GitHub Apps, New GitHub App):
   - Homepage URL: the site URL.
   - Callback URL: `https://EDITOR_HOSTNAME/editor/auth/callback`.
   - Expire user authorization tokens: on.
   - Request user authorization during installation: off. Device flow: off.
   - Webhook: off.
   - Repository permissions: Contents read and write, Pull requests read and
     write, Checks read-only, Metadata read-only. No other permissions or
     events.
   - Where can this GitHub App be installed: only on this account.
3. **Install the App** on the owner's account, for the site repository only.
   GitHub can ask for a private key first ("You must generate a private key in
   order to install your GitHub App"). Generate one on the App page and keep the
   downloaded `.pem` file in the owner's password vault. The key lets the App
   act as itself, for example to request installation tokens. The editor acts
   only for the signed-in owner and never uses it: never copy it to the server
   or mount it in the editor. GitHub refuses to delete an App's only key until
   another one exists, so keep it in the vault.
4. **Record the Client ID** from the App page. It is not secret.
5. **Generate a client secret** on the App page. The Client ID and this secret
   are the only App credentials the editor gets. Save the secret on the server
   in a file outside the repository that only the container user can read:

   ```sh
   # paste the secret, press Enter, then Ctrl-D; it stays out of the shell history
   sudo install -m 0400 -o 1000 -g 1000 /dev/stdin /PATH/TO/editor-client-secret
   ```

6. **Find the owner's numeric user ID**: `gh api users/OWNER_LOGIN --jq .id`.
7. **Build the image** on the server, or build it elsewhere and push it to a
   private registry:

   ```sh
   docker build --platform linux/arm64 --target editor -t site-editor:local .
   ```

8. **Start the editor** next to the site, on the same reverse proxy network:

   ```sh
   SITE_HOST=SITE_HOST EDITOR_HOSTNAME=EDITOR_HOSTNAME EDITOR_OWNER_ID=OWNER_ID \
   EDITOR_GITHUB_CLIENT_ID=CLIENT_ID EDITOR_GITHUB_CLIENT_SECRET_PATH=/PATH/TO/editor-client-secret \
   docker compose --project-name personal-editor -f deploy/compose.editor.yaml up -d
   ```

   Set `EDITOR_IMAGE` if the image comes from a registry. The proxy sends every
   request for `EDITOR_HOSTNAME` to the editor, and redirects `/editor` and
   `/editor/*` on `SITE_HOST` to `https://EDITOR_HOSTNAME/editor/`. The compose
   file builds the editor's origin and its proxy rule from the same
   `EDITOR_HOSTNAME`, and the editor refuses any other host.
9. **Check** `https://EDITOR_HOSTNAME/editor/`: sign in as the owner, create a
   draft and preview it. Then sign in with another GitHub account and confirm
   that the editor refuses it.

10. **Show the owner's controls in the site's header**: set the repository
    variable `PUBLIC_EDITOR_ORIGIN` (Settings, Secrets and variables, Actions,
    Variables) to `https://EDITOR_HOSTNAME`, after the editor runs. The next
    site build uses it. Without it, the header shows only Sign in.

11. **Keep the editor up to date**: every release of the site whose commit changes
    the editor also publishes its image, as the tag `editor` of the site's
    private package. [personal-editor-update.service](../deploy/personal-editor-update.service)
    and its timer ask for it every minute, pull it and restart the editor only
    when it is new, and then remove the old one. Drafts and sessions stay.
    Install [image-update.py](../deploy/image-update.py), which does this, as
    `/usr/local/sbin/image-update`, mode 0755. Put
    `compose.editor.yaml` in `/opt/personal-site/editor/compose.yaml` and the
    variables of step 8 in `/etc/personal-site/editor/runtime.env`, mode 0600.
    Install both units in `/etc/systemd/system`. If the registry login is not
    root's own, add a drop-in with `Environment=DOCKER_CONFIG=`. If the server
    needs more Compose files, the drop-in must clear `ExecStart=` and repeat the
    command with them and with its `flock` prefix: the site's update
    service takes the same lock, so neither removes images while the other
    pulls. The project name must be the one of step 8, as it also names the
    drafts volume. Then run:

    ```sh
    systemctl daemon-reload
    systemctl enable --now personal-editor-update.timer
    ```

    The service does not update `compose.yaml` itself: copy it again when
    `compose.editor.yaml` changes. A run that finds nothing new leaves no line in
    the journal and touches `/run/personal-editor-update/success`. If a new image
    does not become healthy, the service fails and keeps the old image on the
    disk. When containers do not start or the registry does not answer, it also
    fails at each run; it downloads the same images again every half hour at
    most. To pull without asking, run the command of the service by hand, with
    its `Environment` values and `--force` after `compose`. To go back to an older
    version, run `systemctl disable --now personal-editor-update.timer` and start
    the editor with `EDITOR_IMAGE` set to the package's tag `editor-sha-COMMIT`.

To rotate the client secret, generate a new one on the App page, replace the
file, restart the editor and delete the old secret on GitHub. This also signs
every browser out. To do only that, stop the editor, delete `sessions` from the
volume and start the editor. To remove access at once, suspend or delete the
App, and sign every browser out.

The container is read-only, runs as uid 1000 without capabilities, and has no
Docker socket. Drafts live in the `drafts` folder of the `drafts` volume; the
next section backs up that folder. Leave the `sessions` file out of backups and
volume snapshots. An old copy brings back a session that was signed out, with
its access to drafts and to publishing, if GitHub does not refuse its tokens and
the session's thirty days have not ended.

## Back up drafts

A draft exists only on the editor's volume until it is published. The optional
service `drafts-backup` in
[compose.editor-backup.yaml](../deploy/compose.editor-backup.yaml) copies the
drafts to the branch `main` of a private GitHub repository once an hour, with a
commit only when a draft changed. Git keeps the earlier versions, so a draft
that was deleted or overwritten by mistake can come back.

The service mounts only the `drafts` folder, read-only: it cannot see
`sessions` or change a draft. It runs as uid 1000 without capabilities, with a
read-only root and no Docker socket, on its own network, apart from the editor
and the proxy. It connects only to GitHub over SSH, which it accepts only with
GitHub's published host keys; the network itself does not enforce this. Its only
credential is a deploy key of the backup repository. The branch holds the drafts
folder and nothing else: each run makes it match the folder. An empty folder,
as on a new volume before a restore, leaves the backup as it is. Its image is the tag
`editor-backup` of the same package as the editor's. The read-only mount of one
folder of a volume needs Docker Engine 26 or later.

Limits: a deleted draft stays in the history of the backup repository. The key
can write, so someone who controls the server can also push to the backup; the
branch protection below keeps the earlier history. A draft saved while a run
reads it can reach the backup incomplete; the next run replaces it.

**Set it up:**

1. Create a private, empty repository for the backup. In its settings, protect
   `main` (a branch ruleset) against deletion and force pushes, with no bypass.
2. On the server, create a key that only the container user can read:

   ```sh
   sudo ssh-keygen -t ed25519 -N '' -C editor-drafts-backup -f /PATH/TO/editor-backup-key
   sudo chown 1000:1000 /PATH/TO/editor-backup-key
   sudo chmod 0400 /PATH/TO/editor-backup-key
   ```

   Add `/PATH/TO/editor-backup-key.pub` to the backup repository as a deploy
   key, with write access. It reaches only that repository.
3. Add `EDITOR_BACKUP_REPOSITORY=git@github.com:OWNER/BACKUP_REPOSITORY.git` and
   `EDITOR_BACKUP_KEY_PATH=/PATH/TO/editor-backup-key` to the variables of step
   8, and start both files together:

   ```sh
   docker compose --project-name personal-editor -f deploy/compose.editor.yaml \
     -f deploy/compose.editor-backup.yaml up -d --wait
   ```

   When the update services of step 11 already run, put
   `flock /run/lock/personal-site-images.lock` before this command, as before any
   other `docker compose` command that pulls an image.

   Without a registry, build the image with
   `docker build --platform linux/arm64 --target editor-backup -t site-editor-backup:local .`
   With the update service of step 11, put the second file next to
   `compose.yaml`, and add it with `-f` to the command in a drop-in.
4. **Check** that the first run reached the repository:
   `docker compose --project-name personal-editor -f ... logs drafts-backup`.

The first run starts with the container, then one runs every hour. A failed run
writes `The backup of the drafts failed.` with the reason to the log, and the
container becomes unhealthy within two minutes, as it does when no run has
worked for two hours. After a failure, the next run starts five minutes later. `docker ps` shows it, and the update service fails while it
lasts. To run a backup at once, and clear that state after a fix, restart the
service: `docker compose ... restart drafts-backup`. To rotate the key, create a
new one at a new path as in step 2, add it as a deploy key, set
`EDITOR_BACKUP_KEY_PATH` to it, run `up -d --force-recreate drafts-backup` with
both files, check the log, and delete the old key on GitHub and on the server.

**Restore into an empty volume.** With `P` set to the `docker compose` command
above with both files, stop both services so nothing writes to the volume,
create the folder, copy the drafts of `main` and start again. The update service
of step 11 starts stopped services, so stop its timer first and start it again
at the end, with `systemctl stop` and `systemctl start personal-editor-update.timer`.

```sh
$P stop
$P run --rm --no-deps editor mkdir -p -m 0700 /data/drafts
$P run --rm --no-deps -T drafts-backup sh -c \
    'git clone --quiet --bare --depth 1 "$BACKUP_REPOSITORY" /tmp/restore && git -C /tmp/restore archive HEAD' \
  | $P run --rm --no-deps -T editor sh -c 'cd /data/drafts && tar -x --skip-old-files && chmod 0600 ./*.json'
$P up -d --wait
```

The clone stays in the backup container's memory, and a draft that is already
in the folder stays as it is. To restore an older state of the backup, remove
`--depth 1` and replace `HEAD` with the ID of a commit in its history. To bring
back one version of a single draft, download that file from the backup
repository, then copy it with the editor stopped:
`$P run --rm --no-deps -T editor sh -c 'cat > /data/drafts/ID.json && chmod 0600 /data/drafts/ID.json' < ID.json`.

## Configuration

| Variable | Meaning |
| --- | --- |
| `EDITOR_PUBLIC_ORIGIN` | The editor's own public origin, such as `https://editor.example.com`. Origin only: no path. |
| `EDITOR_OWNER_ID` | Numeric GitHub user ID of the only account that may sign in. |
| `EDITOR_GITHUB_CLIENT_ID` | GitHub App client ID. |
| `EDITOR_GITHUB_CLIENT_SECRET_FILE` | File with the GitHub App client secret. |
| `EDITOR_DATA_DIR` | Private folder for drafts and the encrypted sessions. |
| `EDITOR_REPOSITORY` | `owner/name` of the site repository. Default: this repository. |
| `EDITOR_BASE_BRANCH` | Branch that pull requests target. Default: `main`. |
| `EDITOR_REQUIRED_CHECK` | GitHub Actions job that must pass before a merge. Default: `Verify site`. |
| `EDITOR_RELEASE_CHECK` | GitHub Actions job that publishes the site after a merge. Default: `publish`. |
| `EDITOR_SITE_ORIGIN` | The public site's origin, which serves `/posts.json`. The compose file sets it from `SITE_HOST`. Default: `https://andreasimonecosta.dev`. |
| `EDITOR_TMP_DIR` | Folder for preview assets and caches. Default: the system temp folder. |
| `EDITOR_HOST`, `EDITOR_PORT` | Listening address. Default: `0.0.0.0:8080`. |
| `EDITOR_BACKUP_REPOSITORY` | Compose variable for `drafts-backup` only: SSH URL of the backup repository. |
| `EDITOR_BACKUP_KEY_PATH` | Compose variable for `drafts-backup` only: the deploy key file on the server. |
