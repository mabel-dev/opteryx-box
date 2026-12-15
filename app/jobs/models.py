"""Response models for the jobs API.

Trimmed from jobs.opteryx's `app/models/v1.py`. Field names and types are kept
EXACTLY as the fleet publishes them -- Studio is written against that shape, and
this is the whole reason the box can serve an unmodified UI. Dropped: billing
accounts, entitlements, policies, and the native execution trace, none of which
exist here.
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


class JobCreateRequest(BaseModel):
    sql_text: str = Field(..., description="SQL statement to execute")
    client_info: Optional[dict[str, Any]] = Field(None)
    parameters: Optional[dict[str, Any]] = Field(
        None, description="Values for any `:name` placeholders in sql_text"
    )


class JobCreateResponse(BaseModel):
    execution_id: str
    status: str
    created_at: datetime
    status_url: Optional[str] = None


class JobStatusResponse(BaseModel):
    execution_id: str
    status: str
    started_at: Optional[datetime] = None
    finished_at: Optional[datetime] = None
    results_url: Optional[str] = None
    error_message: Optional[str] = None
    error_position: Optional[ErrorPosition] = None


class JobCancelResponse(BaseModel):
    execution_id: str
    cancelled: bool
    status: str


class QueryColumn(BaseModel):
    name: str
    type: str


class QueryStatistics(BaseModel):
    bytes_processed: Optional[int] = None
    messages: Optional[List[str]] = None
    time_total: Optional[float] = None


class QueryJob(BaseModel):
    """One row of `/api/v1/jobs/recent`."""

    execution_id: str
    created_at: Optional[datetime] = None
    finished_at: Optional[datetime] = None
    started_at: Optional[datetime] = None
    updated_at: Optional[datetime] = None
    sql_text: str
    status: str
    submitted_by: Optional[str] = None
    description: Optional[str] = None
    telemetry: Optional[QueryStatistics] = None
    columns: Optional[List[QueryColumn]] = None
    total_rows: Optional[int] = None
    total_size_estimate: Optional[int] = None


class JobResultsResponse(BaseModel):
    """The results envelope.

    `data` is a list of column objects -- `{name, type, values: [...]}` -- not a
    list of rows. It is spliced into the response as pre-rendered JSON bytes rather
    than being built here; see `routes.py` for why.
    """

    execution_id: Optional[str] = None
    error_position: Optional[ErrorPosition] = None
    created_at: Optional[datetime] = None
    started_at: Optional[datetime] = None
    finished_at: Optional[datetime] = None
    sql_text: Optional[str] = None
    submitted_by: Optional[str] = None
    description: Optional[str] = None
    bytes_processed: int = 0
    time_taken_s: float = 0
    time_planning_s: float = 0
    time_executing_s: float = 0
    engine_timings: Dict[str, float] = Field(default_factory=dict)
    sensor_data: Dict[str, Any] = Field(default_factory=dict)
    edges: List[Dict[str, Any]] = Field(default_factory=list)
    error_message: Optional[str] = None
    messages: List[Dict[str, Any]] = Field(default_factory=list)
    total_rows: int = 0
    total_size_estimate: int = 0
    has_trace: bool = False
    data: List[Dict[str, Any]] = Field(default_factory=list)
    next_page: Optional[str] = None


class CheckRequest(BaseModel):
    sql_text: str = Field(..., description="SQL statement to check without executing it")


class CheckResponse(BaseModel):
    valid: bool
    error_message: Optional[str] = None
    error_position: Optional[ErrorPosition] = None
