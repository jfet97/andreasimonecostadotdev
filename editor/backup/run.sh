#!/bin/sh
# Backs up the drafts once an hour, and tries again after five minutes when a run failed.
# The file last-success exists only after a run that worked: the healthcheck reads it.
set -u

while :; do
  if backup.sh; then
    touch /tmp/last-success
    sleep 3600
  else
    rm -f /tmp/last-success
    echo 'The backup of the drafts failed.' >&2
    sleep 300
  fi
done
