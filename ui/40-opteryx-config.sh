#!/bin/sh
# Point Studio at the backend: write OPTERYX_API_URL into config.js at start, so
# one image serves any deployment. Unset leaves the placeholder, which config.js
# reads as "this page's own origin".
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
