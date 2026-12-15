"""Statement checking, for the editor's as-you-type validation.

Studio calls this on a keystroke debounce, so it must be cheap and must never
execute the statement. `Session.check` binds the statement against the catalog --
which catches an unknown table or column, not just a syntax error -- and returns
without running it.
"""

from __future__ import annotations

import logging

from app.engine import session
from app.jobs.models import CheckResponse

logger = logging.getLogger("opteryx.box")


def check_sql(sql_text: str) -> CheckResponse:
    if not sql_text.strip():
        return CheckResponse(valid=False, error_message="sql_text cannot be empty")

    try:
        result = session("check").check(sql_text)
    except Exception as exc:  # noqa: BLE001 - any failure to bind is a failed check
        return CheckResponse(valid=False, error_message=str(exc))

    # `Session.check` reports findings as DATA rather than raising, and its shape is
    # `{ok: bool, error: {type, message, position} | None, ...}`. The engine's
    # `position` already uses the exact field names ErrorPosition declares, so it
    # passes straight through -- no translation, nothing to keep in step.
    if hasattr(result, "as_dict"):
        result = result.as_dict()
    if not isinstance(result, dict):
        return CheckResponse(valid=True)

    error = result.get("error") or {}
    if not error:
        return CheckResponse(valid=bool(result.get("ok", True)))

    return CheckResponse(
        valid=False,
        error_message=error.get("message") or error.get("type") or "statement is not valid",
        error_position=error.get("position"),
    )
