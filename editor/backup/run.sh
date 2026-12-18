#!/bin/sh
# Backs up the drafts once an hour. The file last-success exists only after a run that worked: the healthcheck reads it.
set -u

while :; do
  if backup.sh; then
    touch /tmp/last-success
  else
    rm -f /tmp/last-success
    echo 'The backup of the drafts failed.' >&2
  fi
  sleep 3600
done
