#!/bin/sh
# Run by the nginx image's entrypoint before nginx starts. Two jobs:
#
# 1. Point Studio at the backend: write OPTERYX_API_URL into config.js, so one
#    image serves any deployment. Unset leaves the placeholder, which config.js
#    reads as "this page's own origin".
#
# 2. Optionally forward the API's paths to the api container
#    (OPTERYX_API_UPSTREAM=host:port), for a host with no path routing of its own
#    (Render). Studio and the API then share this origin: no OPTERYX_API_URL, no
#    CORS. Forwarding only -- nginx adds nothing and keeps nothing.
set -eu

config=/usr/share/nginx/html/config.js
if [ -n "${OPTERYX_API_URL:-}" ]; then
    case "$OPTERYX_API_URL" in
        http://*|https://*) ;;
        *) echo "OPTERYX_API_URL must start with http:// or https://" >&2; exit 1 ;;
    esac
    # `|` as the delimiter: a URL has no `|` in it, and has plenty of `/`.
    # Through /tmp, not `sed -i`: nginx runs unprivileged and may rewrite the
    # file it owns, but not create one beside it in a root-owned directory.
    sed "s|__OPTERYX_API_URL__|${OPTERYX_API_URL%/}|" "$config" > /tmp/config.js
    cat /tmp/config.js > "$config"
    echo "opteryx-box UI: API at ${OPTERYX_API_URL%/}"
else
    echo "opteryx-box UI: OPTERYX_API_URL unset, using this page's own origin"
fi

routes=/tmp/opteryx-routes.conf
if [ -n "${OPTERYX_API_UPSTREAM:-}" ]; then
    case "$OPTERYX_API_UPSTREAM" in
        *://*|*/*|*" "*) echo "OPTERYX_API_UPSTREAM is host:port, e.g. opteryx-box-api:10000" >&2; exit 1 ;;
    esac
    # Resolved per request, not once at start: the api container may not be up
    # (or may have moved) when this one starts, and a name nginx cannot resolve
    # at start stops it starting at all.
    resolver=$(awk '/^nameserver/ { print $2; exit }' /etc/resolv.conf)
    case "$resolver" in *:*) resolver="[$resolver]" ;; esac
    cat > "$routes" <<EOF
location ~ ^/(api/|odata/|token\$|me\$|\.well-known/|health\$) {
    resolver $resolver valid=30s;
    set \$opteryx_api http://$OPTERYX_API_UPSTREAM;
    proxy_pass \$opteryx_api;
    proxy_set_header Host \$host;
    proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto \$scheme;
    # A statement runs for as long as it runs, and answers in one response.
    proxy_read_timeout 600s;
    proxy_buffering off;
}
EOF
    echo "opteryx-box UI: forwarding API paths to $OPTERYX_API_UPSTREAM"
else
    cat > "$routes" <<'EOF'
location = /health {
    access_log off;
    default_type text/plain;
    return 200 "ok\n";
}
EOF
fi
