FROM ghcr.io/nginx/nginx-unprivileged:1.30.9-alpine-slim@sha256:2f4941bde3c236817a85477f838e0a327cca4f221a20d01bcd49d5b34153636f AS origin

USER 101:101
EXPOSE 8080
ENTRYPOINT ["nginx", "-g", "daemon off;"]

FROM origin AS playground
ARG PLAYGROUND_FRAME_ANCESTORS=https://andreasimonecosta.dev
USER root
COPY playground/server/nginx.conf.template /etc/nginx/templates/playground.conf.template
COPY playground/app/ /usr/share/nginx/html/
RUN test -s /usr/share/nginx/html/vendor/ocaml/worker.js \
    && test -s /usr/share/nginx/html/vendor/ocaml/stdlib.cmis.js \
    && envsubst '${PLAYGROUND_FRAME_ANCESTORS}' \
        < /etc/nginx/templates/playground.conf.template > /etc/nginx/conf.d/default.conf
USER 101:101

FROM node:24.24.0-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8 AS editor
ENV NODE_ENV=production PLAYWRIGHT_BROWSERS_PATH=/opt/playwright ASTRO_TELEMETRY_DISABLED=1 \
    EDITOR_DATA_DIR=/data EDITOR_TMP_DIR=/tmp/site-editor
WORKDIR /app
COPY package.json package-lock.json ./
# the base image can lag behind Debian security updates, and npm is not used at run time
RUN apt-get update \
    && DEBIAN_FRONTEND=noninteractive apt-get -y upgrade \
    && npm ci --omit=dev --ignore-scripts \
    && npx playwright install --with-deps chromium-headless-shell \
    && npm cache clean --force \
    && rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx /var/lib/apt/lists/* \
    && install -d -m 0700 -o node -g node /data
COPY astro.config.mjs ./
COPY src/ src/
COPY static/images/avatar.jpg static/images/
COPY editor/ editor/
RUN node editor/build.js
USER node
EXPOSE 8080
CMD ["node", "editor/server/main.js"]

FROM alpine:3.23.8@sha256:469c9ea410b9215eaee7976ba6c0639039b444be8e5d638f7abbada189971eb2 AS editor-backup
# ssh needs an account for its user ID, the same as the editor's
RUN apk upgrade --no-cache \
    && apk add --no-cache git openssh-client-default \
    && adduser -D -H -u 1000 backup
COPY editor/backup/github_known_hosts /etc/ssh/github_known_hosts
COPY editor/backup/backup.sh editor/backup/run.sh /usr/local/bin/
ENV GIT_SSH_COMMAND="ssh -i /run/secrets/editor_backup_key -o IdentitiesOnly=yes -o IdentityAgent=none -o BatchMode=yes \
    -o StrictHostKeyChecking=yes -o GlobalKnownHostsFile=/etc/ssh/github_known_hosts -o UserKnownHostsFile=/dev/null \
    -o ConnectTimeout=30 -o ServerAliveInterval=15 -o ServerAliveCountMax=4"
USER 1000:1000
CMD ["run.sh"]

FROM origin AS website
COPY deploy/site.nginx.conf /etc/nginx/conf.d/default.conf
COPY dist/ /usr/share/nginx/html/
# Files for a server that counts page loads, which takes them from the image it runs (see deploy/analytics.md).
# They are outside the web root, and nothing in this image uses them.
COPY deploy/site-analytics.py deploy/analytics-settings.sql deploy/analytics.nginx.conf deploy/compose.analytics.yaml \
    deploy/compose.analytics-site.yaml scripts/analytics/collector.mjs /usr/share/site-analytics/
