.PHONY: install run test lint

install:
	pip install -e ".[test]"

run:
	OPTERYX_DATA_DIR=$${OPTERYX_DATA_DIR:-./data} \
	  uvicorn app.main:service --host 0.0.0.0 --port $${PORT:-8080} --reload

test:
	pytest -q

lint:
	ruff check app tests

ui:
	python scripts/build_ui.py

image: ui
	docker build -t opteryx-box:latest .

# Build a venv from pyproject alone and run the suite in it. Catches the failure
# this project has already hit once: a dependency installed by hand into a dev venv
# and never declared, which imports fine locally and kills the container at startup.
verify-deps:
	rm -rf .venv-verify
	python3 -m venv .venv-verify
	.venv-verify/bin/pip install -q --pre ".[test]"
	PYTHONPATH=. .venv-verify/bin/python -m pytest tests/ -q
