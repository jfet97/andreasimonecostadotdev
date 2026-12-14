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

Validate the staged route and TLS from outside the home network before a cutover. The authoritative DNS servers for `andreasimonecosta.dev` are currently `dns1.p04.nsone.net` through `dns4.p04.nsone.net`, and Porkbun is the registrar. To leave Netlify DNS, copy the existing zone to the replacement DNS provider, then switch nameservers in Porkbun. Stage a certificate for the apex on the Pi before switching the apex record to the new origin. Traefik's current DNS-01 credentials must cover the new zone, or the apex needs its own certificate resolver. Keep the existing Netlify deployment available during the cutover. Disable Netlify's Git integration after the new public route is verified. The repository had no GitHub Actions workflows before this migration.

## Move from Netlify to the Pi

1. In Netlify, stop builds under **Project configuration > Developer settings > Continuous deployment > Build settings** to keep the current deploy live during migration. Then merge the site and [publish workflow](.github/workflows/publish-site.yaml) to `main`. A push builds the site, tests its ARM64 container, and publishes a `:sha-<commit>` tag to GHCR. Only the current `main` tip can update `:latest`. After the first successful run, use GitHub Packages > Package settings > Danger Zone > Change visibility to make the static site package public so the Pi can pull it without credentials. GitHub does not let you make a public package private again.
2. Add `andreasimonecosta.dev` as a Cloudflare DNS zone. Copy the full Netlify DNS zone into Cloudflare, including any mail and verification records. Keep the web records pointed at Netlify during this step. At Porkbun, open **Domain Management**, then **Details**, then **Nameservers** and replace the four existing entries with the two assigned by Cloudflare. The domain registration stays at Porkbun.
3. Install `deploy/compose.yaml` as `/opt/personal-site/compose.yaml` and the supplied service and timer as systemd units. Override `SITE_HOST` in a service drop-in for the staging hostname. Start the update service for the first pull, then enable `personal-site-update.timer`. The Pi pulls every five minutes and Compose replaces the container when the image changes. GitHub never needs network access to the Pi.

   From the folder where you staged `deploy/` on the Pi:

   ```sh
   sudo install -D -m 0644 deploy/compose.yaml /opt/personal-site/compose.yaml
   sudo install -m 0644 deploy/personal-site-update.service deploy/personal-site-update.timer /etc/systemd/system/
   sudo systemctl daemon-reload
   sudo systemctl start personal-site-update.service
   sudo systemctl enable --now personal-site-update.timer
   ```
4. After the new nameservers are active, give the Pi's DNS-01 resolver access to the blog's zone and stage a certificate for `andreasimonecosta.dev`. Set the router to the apex and verify it directly before replacing the Netlify site record with a DNS-only `A` record for the home's public IPv4. Start the blog-only DDNS updater at this cutover so it maintains that record. Preserve the `www` redirect with a proxied `www` record pointing to the apex and a Cloudflare redirect rule that keeps the path and query string.
5. Verify the public apex, `www` redirect, an existing Italian article URL, and the next image update from a mobile connection. In Netlify, use **Project configuration > Developer settings > Continuous deployment > Repository > Manage repository > Unlink the current repository**. Keep the previous Netlify deployment and DNS target available during the cutover. Remove the custom domains from Netlify once the new origin is stable and you no longer need the old origin for rollback. To roll back a later image, stop `personal-site-update.timer`. Use `sudo systemctl edit personal-site-update.service` to set `Environment=SITE_IMAGE=ghcr.io/jfet97/andreasimonecostadotdev@sha256:<known-good-digest>` under `[Service]`. Run `sudo systemctl daemon-reload` and start the update service. After verifying the repair, remove that rollback override, reload systemd, and start the timer again.

See the [Porkbun nameserver instructions](https://kb.porkbun.com/article/22-how-to-change-your-nameservers), [Netlify external DNS instructions](https://docs.netlify.com/manage/domains/configure-domains/configure-external-dns/), and [Netlify unlink instructions](https://docs.netlify.com/build/git-workflows/repo-permissions-linking/#unlink-a-git-repository).


### Dynamic public IP

`@` in Cloudflare means the bare domain `andreasimonecosta.dev`. Its `A` record stores the public IPv4 address. A `CNAME` points at another DNS name. Here the apex uses its own `A` record and depends only on the blog zone.

Use [the DDNS Compose file](deploy/compose.ddns.yaml) in the Pi's `personal-site` directory. Create a Cloudflare DNS Edit token scoped to `andreasimonecosta.dev` and store it in a dedicated file readable only by the updater's UID 1000 and administrators. Supply its absolute path through `SITE_DDNS_TOKEN_FILE`. Keep the site's updater in its own Compose project, such as `personal-site-ddns`, and start it only when the DNS cutover is approved. It updates IPv4 at startup and every five minutes. Confirm its normal update cycle and compare the authoritative A answer with the public IPv4 before removing Netlify. For a DNS rollback, stop the blog's updater before restoring the old Netlify web records.

## OCaml examples

The draft at `http://127.0.0.1:4321/posts/ocaml-snippet-preview/` shows the MDX integration. Build the pinned compiler assets with `sh playground/scripts/toplevel.sh build`, then run `node playground/dev/serve.mjs` next to `npm run dev -- --host 127.0.0.1`. The reader loads the compiler only when they select **Run OCaml**. For asset setup and runner checks, see [the playground guide](playground/README.md).

For production, choose a second hostname such as `play.andreasimonecosta.dev`. Serve only the runner there and keep cookies host-only on the blog. The runner's iframe policy allows the blog origin, while its worker has a separate policy for evaluation and blocks network connections. Build the runner image after preparing the compiler assets:

```sh
sh playground/scripts/toplevel.sh verify
docker build --platform linux/arm64 --target playground -t personal-ocaml-playground:local .
```

The default allowed embedding origin is `https://andreasimonecosta.dev`. Override the `PLAYGROUND_FRAME_ANCESTORS` build argument for a different staging origin. Serve the image through [the separate Compose service](deploy/compose.playground.yaml). Set GitHub's `PUBLIC_OCAML_PLAYGROUND_URL` repository variable to the verified HTTPS runner URL before building a site version with runnable posts. The site publish workflow updates the blog image. Upgrade the separate runner image when its compiler or runner code changes.
