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

FROM origin AS website
COPY deploy/site.nginx.conf /etc/nginx/conf.d/default.conf
COPY dist/ /usr/share/nginx/html/
