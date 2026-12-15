# The backend: engine, catalog access and identity behind one HTTP API. Studio is
# the separate frontend image in ui/. Stateless -- nothing is written per request --
# so run as many of these as the load needs behind any load balancer.
#
# Python 3.14 is required, not preferred: opteryx-core and rugo publish cp314
# wheels only. Every dependency resolves to a wheel, so no C/Rust toolchain ships
# here and the build stays quick.
FROM python:3.14-slim AS builder

COPY --from=ghcr.io/astral-sh/uv:latest /uv /uvx /bin/

WORKDIR /build
COPY pyproject.toml ./
RUN uv venv /opt/venv \
 && uv pip install --no-cache --python /opt/venv/bin/python -r pyproject.toml

# mimalloc 3.3.2 from source. Debian ships 2.0.9, which fragments like glibc: the
# engine's multi-threaded workers scatter freed aggregation memory across per-thread
# arenas that are never returned, so RSS climbs across queries until the container is
# OOM-killed. 3.x's purge control is what actually gives pages back. Only the .so is
# copied forward -- no build toolchain reaches the final image.
FROM python:3.14-slim AS mimalloc
# Source is vendored: GitHub's archive endpoint 503s Cloud Build's egress IPs.
RUN apt-get update && apt-get install -y --no-install-recommends \
        build-essential cmake
COPY vendor/mimalloc-3.3.2.tar.gz /tmp/
RUN echo "ca02384e007f46950598500dfaebde5ff9948c1d231f5a81b058799afa64bbbb  /tmp/mimalloc-3.3.2.tar.gz" | sha256sum -c - \
    && tar xzf /tmp/mimalloc-3.3.2.tar.gz \
    && cmake -S mimalloc-3.3.2 -B /mi -DCMAKE_BUILD_TYPE=Release \
        -DMI_BUILD_SHARED=ON -DMI_BUILD_STATIC=OFF -DMI_BUILD_OBJECT=OFF -DMI_BUILD_TESTS=OFF \
    && cmake --build /mi -j

FROM python:3.14-slim

# libgomp1 is required by the draken/rugo native extensions.
RUN apt-get update && apt-get install -y --no-install-recommends libgomp1 \
    && rm -rf /var/lib/apt/lists/*

COPY --from=mimalloc /mi/libmimalloc.so.3.3 /usr/local/lib/libmimalloc.so.3
COPY --from=builder /opt/venv /opt/venv

RUN useradd --create-home --shell /bin/bash opteryx
WORKDIR /home/opteryx

COPY app ./app
COPY scripts ./scripts

ENV PATH="/opt/venv/bin:$PATH" \
    PYTHONUNBUFFERED=1 \
    PYTHONFAULTHANDLER=1 \
    PYTHONPATH="/home/opteryx" \
    OPTERYX_DATA_DIR=/data \
    PORT=8080

# Route every allocation through mimalloc. LD_PRELOAD is the only reliable global
# swap: ld.so reads it at exec, before the interpreter starts, so it cannot be set
# from Python. 100ms purge delay is the memory/speed knee.
ENV LD_PRELOAD="/usr/local/lib/libmimalloc.so.3" \
    MIMALLOC_PURGE_DELAY=100

# A demo catalog baked into the image, so a backend with no configuration still has
# something to query. Read-only and identical in every copy, so it scales out like
# everything else. Unused the moment OPTERYX_CATALOG_URI points at a real catalog.
RUN mkdir -p /data && python scripts/seed_demo.py --data-dir /data \
 && chown -R opteryx:opteryx /data /home/opteryx /opt/venv

EXPOSE 8080
USER opteryx

# One worker per container: the engine is multi-threaded already, so scale with
# more containers rather than more workers. Nothing ties a request to the process
# that served an earlier one, so any number of containers may sit behind a load
# balancer -- given the same OPTERYX_SIGNING_KEY, so they all accept one token.
CMD exec python -m uvicorn app.main:service --host 0.0.0.0 --port ${PORT:-8080} --workers 1
