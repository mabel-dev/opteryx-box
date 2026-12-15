.PHONY: install run ui-run test lint ui images up verify-deps

install:
	pip install -e ".[test]"

# The API on :8081 against a local demo catalog (seeded on first run), with the
# UI's origin allowed. Run `make ui-run` beside it for Studio on :8080.
run:
	test -f ./data/catalog.db || python scripts/seed_demo.py --data-dir ./data
	OPTERYX_DATA_DIR=$${OPTERYX_DATA_DIR:-./data} \
	OPTERYX_CORS_ORIGINS=$${OPTERYX_CORS_ORIGINS:-http://localhost:8080} \
	  uvicorn app.main:service --host 0.0.0.0 --port $${PORT:-8081} --reload

# Studio as plain static files on :8080, pointed at `make run`'s API -- the same
# substitution the ui image's entrypoint makes, on a scratch copy.
ui-run:
	rm -rf build/ui-dev && mkdir -p build && cp -R ui/site build/ui-dev
	sed -i.bak "s|__OPTERYX_API_URL__|$${OPTERYX_API_URL:-http://localhost:8081}|" build/ui-dev/config.js
	python -m http.server 8080 --directory build/ui-dev

test:
	pytest -q

lint:
	ruff check app tests scripts

ui:
	python scripts/build_ui.py

images:
	docker build -t opteryx-box-api .
	docker build -f ui/Dockerfile -t opteryx-box-ui .

up:
	docker compose up --build

# Build a venv from pyproject alone and run the suite in it. Catches the failure
# this project has already hit once: a dependency installed by hand into a dev venv
# and never declared, which imports fine locally and kills the container at startup.
verify-deps:
	rm -rf .venv-verify
	python3 -m venv .venv-verify
	.venv-verify/bin/pip install -q --pre ".[test]"
	PYTHONPATH=. .venv-verify/bin/python -m pytest tests/ -q
