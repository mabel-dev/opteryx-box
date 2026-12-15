"""Request and response models for the query API.

Field names follow jobs.opteryx's results envelope (`app/models/v1.py` there),
because Studio reads those names. What is gone is everything that only exists to
describe a job that outlives its request: handles, status URLs, paging links,
`/recent` rows and cancel receipts. A query here is answered in the response
that asked for it, so there is nothing to come back for.
"""

from __future__ import annotations

from datetime import datetime
from typing import Any, Dict, List, Optional

from pydantic import BaseModel, Field


class ErrorPosition(BaseModel):
    """Where in the submitted SQL a failure is, for the editor to underline.

    Both conventions, so the client does no arithmetic: 1-based line/column (what
    Monaco's IRange takes) and 0-based offsets (what a string slice takes).
    """

    start_line: int
    start_column: int
    end_line: int
    end_column: int
    start_offset: int
    end_offset: int


class QueryRequest(BaseModel):
    sql_text: str = Field(..., description="SQL statement to execute")
    parameters: Optional[dict[str, Any]] = Field(
        None, description="Values for any `:name` placeholders in sql_text"
    )
    # Accepted and ignored: Studio sends it with every submit.
    client_info: Optional[dict[str, Any]] = None


class QueryColumn(BaseModel):
    name: str
    type: str


class QueryResponse(BaseModel):
    """One statement's whole answer.

    `status` is COMPLETED or FAILED. A statement that fails is still a 200: the
    request worked, the SQL did not, and `error_message`/`error_position` say why.
    A 4xx is kept for a request the box could not even try (empty SQL, no token).

    `data` is a list of column objects -- `{name, type, values: [...]}` -- not a
    list of rows, as jobs.opteryx's results are. It is spliced into the response
    as pre-rendered JSON bytes rather than built here; see `execute.py` for why.
    """

    status: str
    created_at: datetime
    started_at: Optional[datetime] = None
    finished_at: Optional[datetime] = None
    sql_text: str
    submitted_by: Optional[str] = None
    error_message: Optional[str] = None
    error_position: Optional[ErrorPosition] = None
    total_rows: int = 0
    # True when the result had more rows than OPTERYX_MAX_RESULT_ROWS and was cut
    # to that many. `messages` says so too, in words.
    truncated: bool = False
    total_size_estimate: int = 0
    bytes_processed: int = 0
    time_taken_s: float = 0
    time_planning_s: float = 0
    time_executing_s: float = 0
    engine_timings: Dict[str, float] = Field(default_factory=dict)
    messages: List[Dict[str, Any]] = Field(default_factory=list)
    columns: List[QueryColumn] = Field(default_factory=list)
    data: List[Dict[str, Any]] = Field(default_factory=list)


class CheckRequest(BaseModel):
    sql_text: str = Field(..., description="SQL statement to check without executing it")


class CheckResponse(BaseModel):
    valid: bool
    error_message: Optional[str] = None
    error_position: Optional[ErrorPosition] = None
