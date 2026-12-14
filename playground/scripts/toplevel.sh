#!/bin/sh
# Install the browser toplevel assets in playground/app/vendor/ocaml/, check
# them against playground/toplevel/SHA256SUMS, and add .gz copies for servers
# that serve precompressed files (nginx gzip_static).
#
#   toplevel.sh build                 build from pinned sources (Docker BuildKit)
#   toplevel.sh build --update-sums   same, then record the new checksums (after a bump)
#   toplevel.sh fetch BASE_URL        download prebuilt files from BASE_URL/<file>
#   toplevel.sh verify                check the installed files
#
# BUILDX_BUILDER selects the buildx builder, as for any `docker buildx` command.

set -eu

root=$(cd "$(dirname "$0")/.." && pwd)
src=$root/toplevel
out=$root/app/vendor/ocaml
sums=$src/SHA256SUMS
files="worker.js stdlib.cmis.js opam-packages.txt"

sha256() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$@"; else shasum -a 256 "$@"; fi
}

verify() {
  (cd "$out" && sha256 -c "$sums")
}

compress() {
  gzip -9 -n -k -f "$out/worker.js" "$out/stdlib.cmis.js"
}

expected_sum() {
  awk -v f="$1" '$2 == f { print $1 }' "$sums"
}

case ${1:-} in
build)
  mkdir -p "$out"
  docker buildx build --target assets --output "type=local,dest=$out" "$src"
  chmod u+w "$out"/*
  if [ "${2:-}" = --update-sums ]; then
    (cd "$out" && sha256 $files) >"$sums"
    cp "$out/opam-packages.txt" "$src/opam-packages.txt"
    echo "toplevel.sh: recorded new checksums in $sums"
  fi
  verify
  compress
  ;;
fetch)
  base=${2:?usage: toplevel.sh fetch BASE_URL}
  mkdir -p "$out"
  for f in $files; do
    want=$(expected_sum "$f")
    [ -n "$want" ] || { echo "toplevel.sh: $f is missing from $sums" >&2; exit 1; }
    curl -fsSL --retry 3 -o "$out/.$f.part" "$base/$f"
    got=$(sha256 "$out/.$f.part")
    got=${got%% *}
    if [ "$got" != "$want" ]; then
      echo "toplevel.sh: checksum mismatch for $base/$f" >&2
      echo "  expected $want" >&2
      echo "  got      $got" >&2
      echo "  the rejected download is $out/.$f.part" >&2
      exit 1
    fi
    mv "$out/.$f.part" "$out/$f"
  done
  verify
  compress
  ;;
verify)
  verify
  ;;
*)
  sed -n '2,10s/^# \{0,1\}//p' "$0" >&2
  exit 2
  ;;
esac
