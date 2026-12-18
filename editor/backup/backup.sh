#!/bin/sh
# Copies the drafts to the branch main of a Git repository: one commit when a draft changed, none otherwise.
# Each run starts from the remote branch in a new Git folder, apart from the drafts, which this script only reads.
set -eu

repository=${BACKUP_REPOSITORY:?Set BACKUP_REPOSITORY to the URL of the backup repository}
git_dir=$(mktemp -d)
trap 'rm -rf "$git_dir"' EXIT
git init --quiet --bare --initial-branch=main "$git_dir"
# only the drafts themselves: a save writes a temporary file that ends in .tmp first
mkdir -p "$git_dir/info"
printf '%s\n' '*' '!/*.json' > "$git_dir/info/exclude"
export GIT_DIR="$git_dir" GIT_WORK_TREE="${BACKUP_DRAFTS_DIR:-/drafts}"
git config user.name 'Editor drafts backup'
git config user.email 'drafts-backup@localhost'

# exit code 2: the branch does not exist yet
status=0
git ls-remote --exit-code --heads "$repository" refs/heads/main >/dev/null || status=$?
if [ "$status" = 0 ]; then
  # only the last commit: a push needs no more history
  git fetch --quiet --depth=1 "$repository" +refs/heads/main:refs/remotes/backup/main
  git update-ref refs/heads/main refs/remotes/backup/main
  git read-tree main
elif [ "$status" != 2 ]; then
  exit "$status"
fi

git add --all
if git diff --cached --quiet; then
  echo 'No draft changed.'
  exit 0
fi
# a new or lost volume starts empty: keep the backup as it is, until a draft exists again
if [ -z "$(git ls-files)" ]; then
  echo 'The drafts folder is empty, but the backup has drafts: restore them, or delete them from the backup.' >&2
  exit 1
fi
changes=$(git diff --cached --name-only | wc -l | tr -d ' ')
git commit --quiet --message "Back up drafts: $changes changed"
git push --quiet "$repository" refs/heads/main:refs/heads/main
echo "Backed up the drafts: $changes changed."
