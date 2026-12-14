# Site editor

A private, browser-based editor for articles at `/editor/` on the site. The site
owner signs in with GitHub, writes Markdown drafts that stay on the editor's
server, previews them with the site's own article page, and publishes them as a
pull request. The protected `main` branch, its required check and the existing
publish workflow decide when an article goes live. The editor never writes to
`main`.

```
browser ──/editor/──> reverse proxy ──> editor container (Node, no framework)
                          │                ├─ drafts: JSON files on a private volume
                          │                ├─ preview: child process, site's Astro build
                          │                └─ GitHub API: owner's user token, in memory
                          └──other paths──> static site container (unchanged)
```

| Path | Content |
| --- | --- |
| `server/` | HTTP server: sign-in, sessions, drafts, preview, publishing. |
| `app/` | The editor page, its script and style. No build step. |
| `preview/` | Astro project that renders one draft with `src/components/Article.astro`. |
| `test/` | Regression tests with a fake GitHub. Run `npm run test:editor`. |

## How it works

**Sign-in.** The editor uses a GitHub App's user authorization (OAuth with
`state` and PKCE). After GitHub returns, the editor reads the account's numeric
ID and compares it with `EDITOR_OWNER_ID`. Any other account gets a 403 page,
and the editor revokes its token at once. A session is an opaque random ID in a
`__Host-` cookie (`HttpOnly`, `Secure`, `SameSite=Strict`). Sessions and tokens
live only in memory; a restart signs the owner out. Every route except the
sign-in pages and `/healthz` refuses requests without a session, including the
preview and its assets.

**Drafts.** Each draft is a JSON file in `EDITOR_DATA_DIR` (folder mode 0700,
file mode 0600). Saves carry a revision number, so two tabs cannot overwrite
each other. A draft stays after publication, so later edits update the same
article.

**Preview.** The editor writes the draft as a plain `.md` file and runs
`preview/build.js` in a child process. The child gets the file and a minimal
environment: no token, secret or session. It builds with the site's Markdown
settings, Shiki themes and Mermaid renderer, then renders `Article.astro` with
the site's layout and styles. The editor shows the result in an iframe with
`sandbox="allow-same-origin"` and a CSP that forbids scripts. MDX is not
supported: drafts are Markdown only.

**Publishing.** Publish commits `content/posts/<slug>.<lang>.md` to a branch
named `editor/<draft>-<n>`, opens or updates a pull request against `main`, and
asks GitHub to merge it (squash) when the required checks pass. If GitHub
reports the pull request ready, the editor merges it only after every check
passed. The editor shows the check state, a branch behind `main`, conflicts, the
merge and the publish workflow's result. Publishing again is safe: the editor
reuses the open pull request and skips unchanged commits. After the merge, the
existing workflow builds the site image and the server pulls it as before.

## Provision

These steps need the site owner's GitHub account and access to the server that
runs the site. They use placeholders; keep the real values out of the
repository.

1. **Create a GitHub App** in the owner's account settings (Developer settings,
   GitHub Apps, New GitHub App):
   - Homepage URL: the site URL.
   - Callback URL: `https://SITE_HOST/editor/auth/callback`.
   - Expire user authorization tokens: on.
   - Request user authorization during installation: off. Device flow: off.
   - Webhook: off.
   - Repository permissions: Contents read and write, Pull requests read and
     write, Checks read-only, Metadata read-only. No other permissions or
     events.
   - Where can this GitHub App be installed: only on this account.
2. **Install the App** on the owner's account, for the site repository only.
3. **Record the Client ID** from the App page. It is not secret.
4. **Generate a client secret** on the App page. Do not generate a private
   key; the editor does not use one. Save the secret on the server in a file
   outside the repository that only the container user can read:

   ```sh
   # paste the secret, press Enter, then Ctrl-D; it stays out of the shell history
   sudo install -m 0400 -o 1000 -g 1000 /dev/stdin /PATH/TO/editor-client-secret
   ```

5. **Find the owner's numeric user ID**: `gh api users/OWNER_LOGIN --jq .id`.
6. **Build the image** on the server, or build it elsewhere and push it to a
   private registry:

   ```sh
   docker build --platform linux/arm64 --target editor -t site-editor:local .
   ```

7. **Start the editor** next to the site, on the same reverse proxy network:

   ```sh
   SITE_HOST=SITE_HOST EDITOR_OWNER_ID=OWNER_ID EDITOR_GITHUB_CLIENT_ID=CLIENT_ID \
   EDITOR_GITHUB_CLIENT_SECRET_PATH=/PATH/TO/editor-client-secret \
   docker compose -f deploy/compose.editor.yaml up -d
   ```

   Set `EDITOR_IMAGE` if the image comes from a registry. The proxy sends
   `/editor` and `/editor/*` to the editor and all other paths to the site.
8. **Check** `https://SITE_HOST/editor/`: sign in as the owner, create a draft
   and preview it. Then sign in with another GitHub account and confirm that
   the editor refuses it.

To rotate the client secret, generate a new one on the App page, replace the
file, restart the editor and delete the old secret on GitHub. To remove access
at once, suspend or delete the App.

The container is read-only, runs as uid 1000 without capabilities, and has no
Docker socket. Drafts live in the `drafts` volume; back it up if drafts matter
before publication.

## Configuration

| Variable | Meaning |
| --- | --- |
| `EDITOR_PUBLIC_ORIGIN` | Public origin of the site, such as `https://example.com`. |
| `EDITOR_OWNER_ID` | Numeric GitHub user ID of the only account that may sign in. |
| `EDITOR_GITHUB_CLIENT_ID` | GitHub App client ID. |
| `EDITOR_GITHUB_CLIENT_SECRET_FILE` | File with the GitHub App client secret. |
| `EDITOR_DATA_DIR` | Private folder for drafts. |
| `EDITOR_REPOSITORY` | `owner/name` of the site repository. Default: this repository. |
| `EDITOR_BASE_BRANCH` | Branch that pull requests target. Default: `main`. |
| `EDITOR_TMP_DIR` | Folder for preview assets and caches. Default: the system temp folder. |
| `EDITOR_HOST`, `EDITOR_PORT` | Listening address. Default: `0.0.0.0:8080`. |
