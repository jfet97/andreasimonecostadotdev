#!/bin/sh
# Starts the editor with the backup of its drafts, as on a server, with a repository in a volume in place of GitHub.
# Needs EDITOR_IMAGE, EDITOR_BACKUP_IMAGE, the variables of compose.editor.yaml and the network traefik-net.
set -eu

: "${EDITOR_IMAGE:?}" "${EDITOR_BACKUP_IMAGE:?}"
deploy=$(cd "$(dirname "$0")/../deploy" && pwd)
work=$(mktemp -d)
project=editor-backup-smoke
remote=$project-remote
compose() {
  docker compose --project-name "$project" -f "$deploy/compose.editor.yaml" -f "$deploy/compose.editor-backup.yaml" \
    -f "$work/remote.yaml" "$@"
}
cleanup() {
  compose down -v >/dev/null 2>&1 || true
  docker volume rm "$remote" >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT

echo 'not a key: this repository is a folder' > "$work/key"
cat > "$work/remote.yaml" <<EOF
services:
  drafts-backup:
    volumes: ["$remote:/remote.git"]
volumes:
  $remote:
    external: true
EOF
export EDITOR_BACKUP_REPOSITORY=/remote.git EDITOR_BACKUP_KEY_PATH="$work/key"

docker volume create "$remote" >/dev/null
docker run --rm --user 0 -v "$remote:/remote.git" "$EDITOR_BACKUP_IMAGE" \
  sh -c 'git init --quiet --bare --initial-branch=main /remote.git && chown -R 1000:1000 /remote.git'

compose up -d --no-build --wait --wait-timeout 120 || { compose logs; exit 1; }

draft=0123456789abcdef.json
compose exec -T editor node -e "
  const { writeFileSync } = require('node:fs');
  writeFileSync('/data/drafts/$draft', '{}', { mode: 0o600 });
  writeFileSync('/data/drafts/$draft.0a1b2c.tmp', '{', { mode: 0o600 });
  writeFileSync('/data/sessions', 'not a real session file', { mode: 0o600 });
"
in_backup() { compose exec -T drafts-backup "$@"; }

test "$(in_backup backup.sh)" = 'Backed up the drafts: 1 changed.'
test "$(in_backup backup.sh)" = 'No draft changed.'
test "$(in_backup git --git-dir=/remote.git ls-tree --name-only main)" = "$draft"
# the backup sees only the drafts, and cannot change them
test "$(in_backup ls -A /drafts | sort | tr '\n' ' ')" = "$draft $draft.0a1b2c.tmp "
if in_backup touch /drafts/written 2>/dev/null; then echo 'The drafts are writable for the backup.' >&2; exit 1; fi
echo 'The backup of the drafts works.'
