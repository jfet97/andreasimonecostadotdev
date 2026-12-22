# Page-load statistics with GoatCounter

The site's own nginx counts the pages it serves, and a private GoatCounter shows the totals: popular
articles, trends and referral sources. Readers get no script, pixel, cookie or extra request, and the
pages do not change.

It is off until someone opts in on the server. The site image carries the files for it outside the web
root, and nothing in the image uses them. A server that did not opt in runs the site as before.

```text
reader -> nginx of the site -> spool (in memory) -> collector -> GoatCounter <- owner, SSH tunnel
```

- [analytics.nginx.conf](analytics.nginx.conf) adds a second access log with one short line per page load.
- [collector.mjs](../scripts/analytics/collector.mjs) reads these lines and sends them to GoatCounter's
  API with a token that can only add page loads.
- [compose.analytics.yaml](compose.analytics.yaml) runs the collector and GoatCounter 2.7.0.
- [compose.analytics-site.yaml](compose.analytics-site.yaml) adds the log and the spool to the website.
- [site-analytics.py](site-analytics.py) runs on the server. It installs all of this once, and then
  applies each site release together with the files above from the same release.
- [image-update.py](image-update.py) asks the registry whether a tag moved, so that the server pulls only
  a new release. The editor's update service and a site without statistics use it too.

## What the numbers mean

The dashboard says "visits", and that text cannot be changed in GoatCounter. Here a visit is **one page
load that reached the site's server**. It is not a person or a session: someone who opens a page three
times adds three, and there is no number of unique readers.

A request counts when all of this is true:

- it is a `GET` that the site answered with 200, or with 304 because the browser's copy is current;
- it is for an HTML page, not one of the pages that only redirect;
- the browser does not say that it loads the page in advance, inside a frame or from a script;
- its User-Agent looks like a browser and names no known kind of bot.

The total is an estimate:

- **Too low:** a page that the browser shows from its own cache, without asking the server, is not seen.
- **Too high:** a bot that pretends to be a browser counts as a reader.

A missing `Sec-Fetch-*` header does not exclude a request, as older browsers do not send it.

GoatCounter shows addresses without the final slash. Useful filters for the box at the top right:

| Filter | Pages |
| --- | --- |
| `/it in:path at:start` | Italian |
| `/it in:path at:start :not` | English |
| `/posts/ in:path` | articles in both languages |
| `/posts/ in:path at:start` | English articles |
| `/it/posts/ in:path at:start` | Italian articles |

## What is recorded

A line in the spool holds the public page and the host name of the referral source:
`{"page":"/it/posts/","source":"www.google.com"}`. The name of its file gives the hour, in UTC.
GoatCounter stores the totals per page and hour, and per page, source and hour.

- The line never holds the reader's address, User-Agent, query string, exact time, the path of the
  referring page or any identifier. nginx looks at the User-Agent, the referrer and the fetch headers
  only to decide, while it handles the request.
- A source that is an IP address, a local name or not a web address becomes "Other". Known groups such
  as Google or email get one name. Links inside the site become "Internal navigation". The browser
  decides whether to send a referrer; without one the source is unknown.
- GoatCounter's sessions and individual page views are off, so its tables for browsers, systems and
  campaigns stay empty. Its tables for location, language and screen size repeat the daily totals with
  an empty value.
- The database also holds the owner's email address, password hash and sign-in token, and the API token
  in plain text. Treat the data volume and its backups as secrets.

The site's usual access log, and the log of a proxy in front of it, are separate. They can hold client
addresses and full requests. This pipeline neither reads nor changes them. When nginx cannot write to
the spool, it reports that in its usual error log, and such a report can include the request.

## What can be lost

The pipeline prefers a lost page load to one that counts twice, and never holds up the site.

- **GoatCounter is down, or refuses the token or too many requests:** page loads wait in the spool, for
  72 hours from the start of their hour.
- **The result of a request is unknown** (a timeout, a broken connection, a server error, or a collector
  that was killed while it sent) **or GoatCounter refuses some page loads** (HTTP 400, where it may have
  stored the others): the collector does not send that batch again. At most 100 page loads are lost. The
  next try has a single page load, and after each further failure the pause doubles, up to an hour. A
  lasting fault therefore costs a few page loads and not all that wait.
- **GoatCounter is killed:** it keeps accepted page loads in memory for up to 10 seconds. A normal stop
  writes them first.
- **The server restarts, or the site and the collector are stopped at the same time:** what waits in the
  spool is lost, because the spool is in memory.
- **The spool is full** (8 MB, about 100,000 page loads): the site goes on, and new page loads are lost.
  A file is deleted one minute after its hour ends and all of it has been sent, so a flood in the
  current hour stops the counting for up to 61 minutes, also when the collector has read all of it.
  Only a collector that starts for the first time with a full spool gives up the oldest hour earlier.

A normal restart or update of the collector or GoatCounter loses nothing and repeats nothing.

The collector's log has one line per loss, with the number of page loads that may be missing and the
total since the spool began. It never names a page, a source or the token. Docker shows the collector
as unhealthy while page loads cannot get through, and for 15 minutes after a loss.

## Access

GoatCounter listens on the server's loopback only, on port 8085 or `ANALYTICS_PORT`. Open a tunnel and
then `http://localhost:8085`:

```sh
ssh -N -L 8085:127.0.0.1:8085 <server>
```

Keep this loopback path for recovery. To offer the owner an HTTPS sign-in from outside the server,
use a reverse proxy on a bridge shared only with GoatCounter. Keep anonymous dashboard access off,
use one owner account and preserve GoatCounter's login limiter by stripping untrusted client-IP
override headers at the proxy. The public route must exclude collection, the API, signup, account
management, password recovery, export, diagnostic and contact routes. Reject `POST /` so an empty
database cannot accept first-run setup over the public route. GoatCounter accepts unauthenticated
page loads at `/count` on its own listener. Keep that listener reachable only by trusted peers.

The collector's network is internal: no default route and no names from outside. GoatCounter is also on
a second network, which Docker needs for the loopback port. That network has no address translation, so
answers from the internet normally do not find the way back. This is not a firewall: GoatCounter can
still look up names, and reach the server itself and what the server routes to. Use rules of the
server's firewall if you need more. The website joins neither network.

Keep one account, the owner's, and keep the dashboard private:

- [CVE-2026-108740](https://nvd.nist.gov/vuln/detail/CVE-2026-108740) lets a user with few rights give
  themselves more. It affects 2.7.0 and has no fix yet. With the owner alone there is no such user.
- [CVE-2026-142306](https://nvd.nist.gov/vuln/detail/CVE-2026-142306) puts formulas into CSV exports.
  Individual page views are off, so an export has none, but do not open exports in a spreadsheet.

## Opt in

Needed on the server: the site as in [personal-site-update.service](personal-site-update.service), root,
Python 3.9 or later, Docker with Compose, and a free loopback port 8085.

The editor's update service removes images, and a pull fails when that happens beside it. With the
editor on the same server, start each `docker pull` and each `site-analytics` command by hand under
the lock of the update services, for example
`flock /run/lock/personal-site-images.lock site-analytics update --retry`.

1. Stop the timer: `systemctl stop personal-site-update.timer`. Take the tool from the release image,
   and read it: it runs as root.

   ```sh
   image=<SITE_IMAGE of the update service>
   flock /run/lock/personal-site-images.lock docker pull "$image"
   container=$(docker create --network none "$image")
   docker cp "$container:/usr/share/site-analytics/site-analytics.py" .
   docker rm "$container"
   install -m 755 site-analytics.py /usr/local/sbin/site-analytics
   ```

   The update services also need [image-update.py](image-update.py) of this repository. Read it too, and
   install it as `/usr/local/sbin/image-update`, mode 755. `IMAGE_UPDATE` in the file of the next step can
   name another place.

2. Write `/etc/site-analytics.conf`, for root only. Each line is `NAME=value` without quotes, and every
   value also reaches Docker and the Compose files.

   ```sh
   SITE_DIR=/opt/personal-site
   SITE_COMPOSE_FILES=compose.yaml
   SITE_HOST=andreasimonecosta.dev
   SITE_IMAGE=ghcr.io/jfet97/andreasimonecostadotdev-release:latest
   ```

   Compare it with `systemctl cat personal-site-update.service`: put each Compose file of its commands
   into `SITE_COMPOSE_FILES`, separated by commas and in the same order, and copy each `Environment`
   value, such as `DOCKER_CONFIG` for the registry login. Your own files stay yours: the tool reads them
   and never changes them. `ANALYTICS_PORT`, `ANALYTICS_STATE_DIR` (`/var/lib/site-analytics`) and
   `ANALYTICS_TOKEN_FILE` (in the state directory) are optional.

3. Create the statistics. GoatCounter asks for a password and does not show it. Keep it in a password
   manager.

   ```sh
   site-analytics setup <owner's email>
   ```

4. Let the timer use the tool. Put this in
   `/etc/systemd/system/personal-site-update.service.d/zz-analytics.conf`, and leave other drop-ins in
   place. It replaces the command of the service, and takes the lock that the editor's update service also takes;
   the time limit leaves room for the first downloads and for a wait on that lock.

   ```ini
   [Service]
   ExecStart=
   ExecStart=/usr/bin/flock /run/lock/personal-site-images.lock /usr/local/sbin/site-analytics update
   TimeoutStartSec=30min
   ```

5. Run it once, look at the result, and start the timer:

   ```sh
   systemctl daemon-reload
   systemctl start personal-site-update.service
   systemctl show personal-site-update.service -p Result,ExecMainExitTimestamp
   journalctl -u personal-site-update.service -n 30
   systemctl start personal-site-update.timer
   ```

### Verify

1. The site answers, and `docker inspect` shows the website healthy, with the spool as its only
   writable volume.
2. Open an English and an Italian article in a browser. Each appears in the dashboard within a minute.
3. `site-analytics compose ps` shows both services healthy, and `site-analytics compose logs collector`
   shows only `collector ready`.
4. `ss -ltn` shows port 8085 on `127.0.0.1` only. From another machine the port refuses connections.

## Updates

Every run of the timer asks the registry for the digest of the release, and pulls it only when it is new.
A pull writes to the disk even when nothing changed, and the question does not. The tool takes the analytics
files out of the image, so the site and these files always belong to the same tested release, and no other
credential is needed.

A run that finds nothing new starts what does not run, and leaves no line in the journal. It touches
`/run/personal-site-update/success`, so the time of that file is the time of the last good run. When the
registry does not answer, the site stays as it is and the service fails until it answers.

A new release goes through these steps:

1. It checks everything before anything restarts: the Compose files, the nginx file inside the new
   image, and the collector. A release that fails here changes nothing, and the service fails at each run
   until there is a better release. It downloads and checks the same release again every half hour only.
2. It starts the collector and GoatCounter, waits until they are healthy, and then does the same with
   the website. What did not change is not restarted. The database, the token and what waits in the
   spool stay.
3. If a container does not become healthy, the tool goes back to the last good release, which it keeps
   on the server. The service fails once, with exit status 3. Later runs only note in the log that they
   leave that release alone, and the next release is tried as usual. `site-analytics update --retry`,
   under the lock as in [Opt in](#opt-in), tries the same one again.

When the containers of the current release do not start, the tool downloads its images once more, as a
pull that was cut off can leave a damaged one. It does that every half hour at most.

When only the statistics fail to start and their files did not change, the site is updated anyway, and the
service fails at each run until they start again. A run that was killed is finished or undone by the next one.

**The release cannot give itself more rights.** Docker applies these Compose files as root, so the tool
accepts only what it knows: the two services without privileges, their mounts, networks and volumes,
and the loopback port. Images, limits, environment values and commands can change by themselves. For
anything else, install a newer `site-analytics` by hand, as in step 1 above. The tool says when the
release has one, and never replaces itself.

**A GoatCounter version that changes the database waits for you.** The tool asks the new version about a
copy of the data. When nothing needs a migration, it is applied like everything else. Otherwise
the running version stays, the rest of the release is applied, and the log of that run says so. Read the release
notes, then run this; it makes a backup first and returns to it if the new version does not start:

```sh
site-analytics upgrade-goatcounter
```

When you change these files in the repository, keep them working with the GoatCounter version before,
as a server may still wait for its migration. Both release Compose files must use ASCII and may not
contain `include`, `extends`, `env_file`, `label_file`, a backslash or an exclamation mark. The website
fragment may use only the two analytics mount variables. The analytics project receives only Docker
client and `ANALYTICS_*` environment settings and does not load a local `.env` file. Changes to
`analytics-settings.sql` reach new
installations only. A new redirect in `astro.config.mjs` also belongs in `$analytics_page` in
`analytics.nginx.conf`; the test below fails until then.

## Roll back

- **To the release before**, from local files only, so it also works without the registry:

  ```sh
  site-analytics rollback
  ```

  The timer then leaves that bad release alone until a new one is published.
- **To the site without statistics:** move `zz-analytics.conf` out of the drop-in directory, then run
  `systemctl daemon-reload` and `systemctl start personal-site-update.service`. The website comes back
  without the log. Only then run `site-analytics compose down`, as the website cannot start without the
  spool volume. This keeps the statistics; `site-analytics compose down -v` deletes them. Without the
  registry, start the website from the image that is there, with all your Compose files:

  ```sh
  cd /opt/personal-site
  SITE_HOST=andreasimonecosta.dev SITE_IMAGE=<image> docker compose --project-name personal-site \
    -f compose.yaml up -d --no-build --pull never --wait website
  ```

## Maintain

These commands work from any root shell and wait for a running update. Run those that pull an image, such
as `upgrade-goatcounter`, under the lock as in [Opt in](#opt-in).

- **Retention:** GoatCounter deletes totals older than 730 days, once a day. To change it, use Settings in
  the dashboard. Delete old backups yourself, also those in `/var/lib/site-analytics/backups`.
- **Backup:** `site-analytics backup <file>` makes a consistent copy while everything runs, checks it,
  and lets only root read it. Keep copies on another machine as private as the server.
- **Restore:** `site-analytics restore <file>` checks the file before it touches anything, replaces the
  database and makes a new token, because the old database can hold an old one. The replaced database
  stays in the data volume in `before-restore` until the next restore.
- **New token:** `site-analytics new-token`. The old one works until the collector uses the new one.
- **Password:** change it in the dashboard.

## Test

`npm test` covers the collector. The rest runs in disposable containers with made-up data:

```sh
npm run build
docker build -t andreasimonecostadotdev:local .
npm run test:analytics -- andreasimonecostadotdev:local
npm run test:analytics-update -- andreasimonecostadotdev:local
```

The first test sends page loads through the complete pipeline. The second one installs the statistics on
a site, applies good and bad releases, and runs every command above. Each takes a few minutes. Pull
requests run both, and so does the publish workflow before it pushes a release.
