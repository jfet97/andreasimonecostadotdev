# Page-load statistics with GoatCounter

The site's own nginx counts the pages it serves, and a private GoatCounter shows the totals: popular
articles, trends and referral sources. Readers get no script, pixel, cookie or extra request, and the
pages do not change.

It is off until someone activates it on the server. The site image does not contain it, so merging or
publishing this repository does not start it.

```text
reader -> nginx of the site -> spool (in memory) -> collector -> GoatCounter <- owner, SSH tunnel
```

- [analytics.nginx.conf](analytics.nginx.conf) adds a second access log with one short line per page load.
- [collector.mjs](../scripts/analytics/collector.mjs) reads these lines and sends them to GoatCounter's
  API with a token that can only add page loads.
- [compose.analytics.yaml](compose.analytics.yaml) runs the collector and GoatCounter 2.7.0.
- [compose.analytics-site.yaml](compose.analytics-site.yaml) adds the log and the spool to the website.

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

- **GoatCounter is down or refuses the token:** page loads wait in the spool for up to three days.
- **The result of a request is unknown** (a timeout, a broken connection, a server error, or a collector
  that was killed while it sent): the collector does not send those page loads again. That is at most
  100 each time, and its log says so. A normal restart does not cause this.
- **GoatCounter is killed:** it keeps accepted page loads in memory for up to 10 seconds. A normal stop
  writes them first.
- **The server restarts, or the site and the collector are stopped at the same time:** what waits in the
  spool is lost, because the spool is in memory.
- **The spool is full** (8 MB, about 100,000 page loads): new page loads are lost until there is room. A
  file is deleted one minute after its hour ends and all of it has been sent.

## Access

GoatCounter listens on the server's loopback only, on port 8085 or `ANALYTICS_PORT`. Open a tunnel and
then `http://localhost:8085`:

```sh
ssh -N -L 8085:127.0.0.1:8085 <server>
```

Do not give it a public route. GoatCounter always accepts unauthenticated page loads at `/count`, so
whoever reaches the port can add false numbers: here, users of the server and the collector. The
collector's network has no way out. GoatCounter's second network exists for the loopback port, and
without address translation it has no way to the internet either. The website joins neither of them.

Keep one account, the owner's, and keep the dashboard private:

- [CVE-2026-108740](https://nvd.nist.gov/vuln/detail/CVE-2026-108740) lets a user with few rights give
  themselves more. It affects 2.7.0 and has no fix yet. With the owner alone there is no such user.
- [CVE-2026-142306](https://nvd.nist.gov/vuln/detail/CVE-2026-142306) puts formulas into CSV exports.
  Individual page views are off, so an export has none, but do not open exports in a spreadsheet.

## Activate

Needed on the server: Docker with Compose, root, and free loopback port 8085. Put `compose.analytics.yaml`,
`analytics-settings.sql` and `collector.mjs` in a private directory, and `compose.analytics-site.yaml` and
`analytics.nginx.conf` next to the site's `compose.yaml`. The last file and `collector.mjs` need mode
`644`, because the containers read them as other users.

1. In the private directory, create the site before anything listens. GoatCounter asks for the password
   and does not show it.

   ```sh
   umask 077
   export ANALYTICS_COLLECTOR=$PWD/collector.mjs ANALYTICS_TOKEN_FILE=$PWD/collector-token
   dc() { docker compose --project-name personal-analytics -f compose.analytics.yaml "$@"; }
   dc run --rm --no-deps goatcounter db create site -createdb \
     -vhost=analytics.internal -user.email=<owner's email>
   dc run --rm --no-deps -T goatcounter db query -format=exec "$(cat analytics-settings.sql)"
   ```

2. Create the collector's token and write it to its file without showing it:

   ```sh
   dc run --rm --no-deps -T goatcounter db create apitoken -user=1 -name=collector -perm=count
   dc run --rm --no-deps -T goatcounter db query -format=csv \
     "select token from api_tokens where name = 'collector'" | sed -n 2p > collector-token
   chown 10002 collector-token && chmod 400 collector-token
   ```

3. Start both services, open the tunnel and sign in:

   ```sh
   dc up -d --wait
   ```

4. In the site's directory, test the nginx file with the image that runs now. A file that nginx cannot
   read or parse would stop the site from starting.

   ```sh
   docker run --rm --network none --read-only --tmpfs /tmp --entrypoint nginx \
     -v "$PWD/analytics.nginx.conf:/etc/nginx/conf.d/analytics.conf:ro" <site image> -t
   ```

5. Make the updater use the second Compose file too. Otherwise its next run takes the counting away.
   Stop it with `systemctl stop personal-site-update.timer`. `systemctl cat personal-site-update.service`
   shows the commands in use, which another drop-in may have changed already. Repeat these commands in
   `/etc/systemd/system/personal-site-update.service.d/zz-analytics.conf`, each with the new file last.
   For the unit in this repository:

   ```ini
   [Service]
   ExecStart=
   ExecStart=/usr/bin/docker compose --project-name personal-site -f compose.yaml -f compose.analytics-site.yaml pull website
   ExecStart=/usr/bin/docker compose --project-name personal-site -f compose.yaml -f compose.analytics-site.yaml up -d --no-build --wait --wait-timeout 75 website
   ```

   Run `systemctl daemon-reload` and `systemctl start personal-site-update.service`, which replaces the
   website container. Then start the timer again.

## Verify

1. The site answers, and `docker inspect` shows the website healthy with the spool as its only writable mount.
2. Open an English and an Italian article in a browser. Each appears in the dashboard within a minute.
3. `dc ps` shows both services healthy, and `dc logs collector` shows only `collector ready`.
4. `ss -ltn` shows port 8085 on `127.0.0.1` only. From another machine the port refuses connections.

The collector becomes unhealthy when page loads have waited for some minutes. Its log gives the reason
and never a page, a source or the token.

## Roll back

The site does not need the other containers. To stop counting, move `zz-analytics.conf` out of the
drop-in directory, then run `systemctl daemon-reload` and `systemctl start personal-site-update.service`:
the website comes back without the log. Leave other drop-ins in place. Do this before `dc down`, as the
website cannot start without the spool volume. `dc down` keeps the statistics; `dc down -v` deletes them.

## Maintain

- **Retention:** GoatCounter deletes totals older than 730 days, once a day. To change it, use Settings in
  the dashboard. Delete old backups yourself.
- **Backup:** make a consistent copy while GoatCounter runs, and keep it private:

  ```sh
  dc exec -T goatcounter goatcounter db query -format=exec "vacuum into 'goatcounter-data/backup.sqlite3'"
  dc cp goatcounter:/home/goatcounter/goatcounter-data/backup.sqlite3 backup.sqlite3
  dc exec -T goatcounter rm goatcounter-data/backup.sqlite3
  ```

- **Restore:** this keeps the replaced database in the folder `before`.

  ```sh
  dc stop goatcounter
  dc run --rm --no-deps -T --entrypoint sh goatcounter -c \
    'cd goatcounter-data && mkdir -p before && mv db.sqlite3* before/ && cat > db.sqlite3' < backup.sqlite3
  dc up -d --wait goatcounter
  ```

- **New token:** delete the old one, repeat step 2 of the activation, and recreate the collector, which
  reads the file at its start. Page loads wait in the meantime.

  ```sh
  dc exec -T goatcounter goatcounter db query -format=exec "delete from api_tokens where name = 'collector'"
  # step 2
  dc up -d --wait --force-recreate --no-deps collector
  ```

- **New GoatCounter version:** read the release notes, make a backup, and change the tag and the digest
  together. Then run `dc stop goatcounter`, `dc run --rm --no-deps goatcounter db migrate all` and
  `dc up -d --wait`. An older version cannot read a migrated database: to go back, restore the backup.
- **New redirect in `astro.config.mjs`:** add it to `$analytics_page` in `analytics.nginx.conf`. The test
  below fails until then.

## Test

`npm test` covers the collector. The complete pipeline runs in disposable containers with made-up data:

```sh
npm run build
docker build -t andreasimonecostadotdev:local .
npm run test:analytics -- andreasimonecostadotdev:local
```

It takes about three minutes. On Docker Desktop it skips one check, that GoatCounter has no way to the
internet, because Docker Desktop translates addresses itself. Pull requests run all of it on Linux.
