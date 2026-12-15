# The frontend: Studio as static files, and nothing else. No state, no logic on
# the server side -- nginx serves what scripts/build_ui.py built into ui/site,
# and config.js tells the browser where the backend API is.
#
# Build from the repository root:  docker build -f ui/Dockerfile -t opteryx-box-ui .
FROM nginxinc/nginx-unprivileged:1.29-alpine

COPY ui/nginx.conf /etc/nginx/conf.d/default.conf
COPY --chown=nginx:nginx ui/site /usr/share/nginx/html
# Run by the image's entrypoint before nginx starts.
COPY --chmod=0755 ui/40-opteryx-config.sh /docker-entrypoint.d/40-opteryx-config.sh

# Where browsers reach the backend, e.g. https://opteryx-api.example.internal.
# Unset means "the same origin as this page", for a proxy that serves both.
ENV OPTERYX_API_URL=""

EXPOSE 8080
