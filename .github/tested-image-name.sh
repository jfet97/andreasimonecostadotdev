#!/usr/bin/env bash
# Names the site image of one set of files, built on one parent commit with one set of public settings.
# A pull request's check keeps its image under this name, and the release of the same files on main takes it.
set -euo pipefail
settings=$(printf '%s\n' "${PUBLIC_OCAML_PLAYGROUND_URL-}" "${PUBLIC_COMMENTS_PROVIDER-}" "${PUBLIC_REMARK42_URL-}" \
  "${PUBLIC_EDITOR_ORIGIN-}" | sha256sum | cut -c1-16)
printf 'site-image-%s-%s-%s\n' "$(git rev-parse 'HEAD^{tree}')" "$(git rev-parse 'HEAD^1')" "$settings"
