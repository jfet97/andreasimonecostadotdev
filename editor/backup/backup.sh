#!/bin/sh
# Copies the drafts to the branch main of a Git repository: one commit when a draft changed, none otherwise.
# The remote branch is the reference at each run, so a failed push leaves nothing behind locally.
set -eu

repository=${BACKUP_REPOSITORY:?Set BACKUP_REPOSITORY to the URL of the backup repository}
# the Git folder is apart from the drafts, which this script only reads
git_dir=${BACKUP_GIT_DIR:-/tmp/backup.git}
if [ ! -d "$git_dir" ]; then
  git init --quiet --bare --initial-branch=main "$git_dir"
  git --git-dir="$git_dir" config user.name 'Editor drafts backup'
  git --git-dir="$git_dir" config user.email 'drafts-backup@localhost'
  # only the drafts themselves: a save writes a temporary file that ends in .tmp first
  mkdir -p "$git_dir/info"
  printf '%s\n' '*' '!/*.json' > "$git_dir/info/exclude"
fi
export GIT_DIR="$git_dir" GIT_WORK_TREE="${BACKUP_DRAFTS_DIR:-/drafts}"

# exit code 2: the branch does not exist yet
status=0
git ls-remote --exit-code --heads "$repository" refs/heads/main >/dev/null || status=$?
if [ "$status" = 0 ]; then
  # only the last commit: a push needs no more history
  git fetch --quiet --depth=1 "$repository" +refs/heads/main:refs/remotes/backup/main
  git update-ref refs/heads/main refs/remotes/backup/main
  git read-tree refs/heads/main
elif [ "$status" = 2 ]; then
  git update-ref -d refs/heads/main 2>/dev/null || true
  git read-tree --empty
else
  exit "$status"
fi

git add --all
if git diff --cached --quiet; then
  echo 'No draft changed.'
  exit 0
fi
changes=$(git diff --cached --name-only | wc -l | tr -d ' ')
git commit --quiet --message "Back up drafts: $changes changed"
git push --quiet "$repository" refs/heads/main:refs/heads/main
echo "Backed up the drafts: $changes changed."
