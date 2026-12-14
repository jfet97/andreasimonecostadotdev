# Builds the browser toplevel assets from pinned sources:
#
#   worker.js       the js_of_ocaml-toplevel reference Web Worker (compiler + toplevel)
#   stdlib.cmis.js  the stdlib .cmi bundle the worker loads at start-up
#
# Every input is pinned: the base image by digest (it fixes the OCaml compiler),
# opam-repository by commit, and the packages by version. Run it through
# playground/scripts/toplevel.sh, which also checks the output against SHA256SUMS.

# OCaml 5.5.2 on Debian 12 (multi-arch manifest list, rebuilt 2026-12-05).
ARG BASE_IMAGE=ocaml/opam:debian-12-ocaml-5.5@sha256:056d7ada96dc98268f3ea127dabd5c10fe24b80840c343a3e689c6a38ea03fac

FROM ${BASE_IMAGE} AS deps
# Same opam-repository commit as ocaml.org/play (ocaml/ocaml.org#4006): it has
# js_of_ocaml 6.5.0, the first release with the toplevel worker libraries.
ARG OPAM_REPO_COMMIT=ca403de684b07caee6f246b36a2f3a1787d780ac
ARG OCAML_VERSION=5.5.2
ARG JSOO_VERSION=6.5.0
USER opam
WORKDIR /home/opam
RUN have=$(opam exec -- ocamlc -version) && [ "$have" = "$OCAML_VERSION" ] \
 || { echo "base image has OCaml ${have:-?}, expected $OCAML_VERSION" >&2; exit 1; }
RUN { git -C opam-repository cat-file -e "$OPAM_REPO_COMMIT^{commit}" 2>/dev/null \
      || git -C opam-repository fetch --quiet origin "$OPAM_REPO_COMMIT"; } \
 && git -C opam-repository checkout --quiet "$OPAM_REPO_COMMIT" \
 && opam update --quiet
RUN opam install -y \
      "js_of_ocaml-compiler.$JSOO_VERSION" \
      "js_of_ocaml.$JSOO_VERSION" \
      "js_of_ocaml-toplevel.$JSOO_VERSION" \
 && opam clean -a -c -s --logs

FROM deps AS build
WORKDIR /home/opam/toplevel
COPY --chown=opam:opam dune-project dune worker.ml ./
RUN opam exec -- dune build --profile=release ./worker.js ./stdlib.cmis.js \
 && mkdir /home/opam/out \
 && cp _build/default/worker.js _build/default/stdlib.cmis.js /home/opam/out/ \
 && opam list --installed --columns=package --short > /home/opam/out/opam-packages.txt

FROM scratch AS assets
COPY --from=build /home/opam/out/ /
