# Andrea Simone Costa's site

Static Astro site. Use Node.js 24 LTS and npm.

## Write and preview

1. Run `npm ci` and then `npm run dev`. In VS Code, the **Preview site and drafts** task runs the same command.
2. Add a `.md` file in `content/posts/` with this frontmatter. Use `.mdx` when the article needs a component.

   ```yaml
   ---
   title: "A new article"
   description: "A short summary for the archive and link previews."
   date: "2026-12-14"
   lang: en
   slug: new-article
   draft: true
   ---
   ```

3. Use **Markdown: Open Preview to the Side** in VS Code for the text. Open `/posts/new-article/` in the local Astro site for the actual layout, code highlighting and MDX components. Use `/it/posts/new-article/` for an Italian article. Both views refresh as you write.
4. Set `draft: false` to include the article in the static build. `npm run check` validates the project and `npm run build` writes to `dist/`. `npm run preview` serves that production build locally.

Add `series`, `categories` and `tags` as lists. Give both language versions the same `translation` value to link them. Keep `slug` stable after publication because comments and incoming links use the article URL. Images in `static/images/` remain available at `/images/`. Use `featuredImage: /images/...` for a cover. Astro generates responsive WebP variants for the covers and portrait. The first English homepage selects about 18 KB of portrait and cover images on both the tested desktop and mobile widths, down from about 1.03 MB of originals.

## Package the static origin

Run `npm run build` before `docker build --platform linux/arm64 -t andreasimonecostadotdev:local .`. The image contains the generated site and NGINX. The Pi Compose file attaches the container to the existing `traefik-net` and serves only on the container network. It runs as UID/GID 101 with all capabilities dropped, privilege escalation disabled, and only an 8 MiB `/tmp` writable. It receives no application secrets or volume mounts.

For staging, use a hostname in the blog's DNS zone after the Pi's Traefik resolver can issue its certificate. For example:

```sh
SITE_HOST=preview.andreasimonecosta.dev docker compose -f deploy/compose.yaml config
```

## Publish to the Pi

Pull requests to `main` run [Site CI](.github/workflows/verify-site.yaml). It checks Astro, builds the ARM64 image, and tests the running container for public EN/IT routes, canonical links, feeds, images, and draft exclusion. The [publish workflow](.github/workflows/publish-site.yaml) uses the same checks before it pushes the image to GHCR. Only the current `main` tip can update `:latest`. Releases go to `ghcr.io/jfet97/andreasimonecostadotdev-origin`. Keep this package private.

1. Verify the package is private in GitHub Packages. Give the Pi a classic GitHub personal access token with `read:packages` from an account that can read this package. Sign in as the Docker client used by the systemd updater:

   ```bash
   read -rs -p 'GitHub token: ' site_registry_token
   printf '\n'
   printf '%s' "$site_registry_token" | sudo docker login ghcr.io --username YOUR_GITHUB_USERNAME --password-stdin
   unset site_registry_token
   sudo docker pull ghcr.io/jfet97/andreasimonecostadotdev-origin:latest
   ```

   The registry login stays on the Pi host. Keep it out of Compose and the website container. Install `deploy/compose.yaml` as `/opt/personal-site/compose.yaml`. Use a service drop-in to set `SITE_HOST` to a staging hostname in the blog zone. Start the update service for the first pull, then enable `personal-site-update.timer`. The Pi checks for an updated image every five minutes.

   From the folder where you staged `deploy/` on the Pi:

   ```sh
   sudo install -D -m 0644 deploy/compose.yaml /opt/personal-site/compose.yaml
   sudo install -m 0644 deploy/personal-site-update.service deploy/personal-site-update.timer /etc/systemd/system/
   sudo systemctl daemon-reload
   sudo systemctl start personal-site-update.service
   sudo systemctl enable --now personal-site-update.timer
   ```
2. Before changing nameservers, copy the existing DNS zone into Cloudflare, including mail and verification records. Keep the web records pointed at the current origin. At Porkbun, open **Domain Management > Details > Nameservers** and enter the nameservers assigned by Cloudflare. [Porkbun nameserver instructions](https://kb.porkbun.com/article/22-how-to-change-your-nameservers)
3. Give the Pi's DNS-01 resolver access to the blog zone. Verify the staging route and TLS from outside the home network. Set `SITE_HOST` to `andreasimonecosta.dev` and verify the apex certificate before pointing the apex `A` record to the home's public IPv4. Start the blog's DDNS updater at cutover. Preserve the `www` redirect with a proxied `www` record and a redirect that keeps the path and query string.
4. Check the public apex, the `www` redirect, an existing Italian article URL, and an image update from a mobile connection. Keep the previous deployment and DNS target available until the new origin is stable.

To roll back an image, stop `personal-site-update.timer` and wait for any active `personal-site-update.service` run to finish. Use `sudo systemctl edit personal-site-update.service` to set `Environment=SITE_IMAGE=ghcr.io/jfet97/andreasimonecostadotdev-origin@sha256:<known-good-digest>` under `[Service]`. Reload systemd and start the update service. Once the repaired image is verified, remove the override, reload systemd, and start the timer again.

### Dynamic public IP

`@` in Cloudflare means the bare domain `andreasimonecosta.dev`. Its `A` record stores the public IPv4 address. A `CNAME` points at another DNS name. Here the apex uses its own `A` record and depends only on the blog zone.

Use [the DDNS Compose file](deploy/compose.ddns.yaml) in the Pi's `personal-site` directory. Create a Cloudflare DNS Edit token scoped to `andreasimonecosta.dev` and store it in a dedicated file readable only by the updater's UID 1000 and administrators. Supply its absolute path through `SITE_DDNS_TOKEN_FILE`. Keep the site's updater in its own Compose project, such as `personal-site-ddns`, and start it only when the DNS cutover is approved. It updates IPv4 at startup and every five minutes. Confirm its normal update cycle and compare the authoritative A answer with the public IPv4 before retiring the previous origin. For a DNS rollback, stop the blog's updater before restoring the previous web records.

## OCaml examples

The draft at `http://127.0.0.1:4321/posts/ocaml-snippet-preview/` shows the MDX integration. Build the pinned compiler assets with `sh playground/scripts/toplevel.sh build`, then run `node playground/dev/serve.mjs` next to `npm run dev -- --host 127.0.0.1`. The reader loads the compiler only when they select **Run OCaml**. For asset setup and runner checks, see [the playground guide](playground/README.md).

For production, choose a second hostname such as `play.andreasimonecosta.dev`. Serve only the runner there and keep cookies host-only on the blog. The runner's iframe policy allows the blog origin, while its worker has a separate policy for evaluation and blocks network connections. Build the runner image after preparing the compiler assets:

```sh
sh playground/scripts/toplevel.sh verify
docker build --platform linux/arm64 --target playground -t personal-ocaml-playground:local .
```

The default allowed embedding origin is `https://andreasimonecosta.dev`. Override the `PLAYGROUND_FRAME_ANCESTORS` build argument for a different staging origin. Serve the image through [the separate Compose service](deploy/compose.playground.yaml). Set GitHub's `PUBLIC_OCAML_PLAYGROUND_URL` repository variable to the verified HTTPS runner URL before building a site version with runnable posts. The site publish workflow updates the blog image. Upgrade the separate runner image when its compiler or runner code changes.

## Comments

Utterances reads the existing public discussion threads from `jfet97/blog-comments`. Readers sign in with GitHub to post.

For the later move to Remark42, stage a separate persistent service using GitHub OAuth with anonymous sign-in disabled. Test sign-in on Safari and Firefox and verify that comment authentication cookies do not reach the OCaml runner. Keep the blog and its image updater independent of comment storage and backups.

Export the existing issues and comment bodies before switching providers. The initial review found seven retrievable comments across four article threads, while the issue counters report eight. Reconcile this before cutover. Use the existing absolute article URLs, including their language prefix and trailing slash. Preserve timestamps and use stable import IDs and numeric GitHub identities. Keep attribution to deleted accounts separate from active sign-in identities.

Import into the staging comment store and verify the counts, URLs, formatting, and ownership before opening it to writes. A Remark42 restore replaces the site's comment data. Back up the imported store, then switch the widget only after checking sign-in and moderation. The original issue threads remain available for rollback. [Remark42 authentication](https://remark42.com/docs/configuration/authorization/) and [restore behavior](https://remark42.com/docs/backup/restore/).
