from __future__ import annotations

import logging
import os
import time
from collections.abc import Iterator
from contextlib import contextmanager
from contextvars import ContextVar
from datetime import datetime, timezone
from pathlib import Path


_LOG_DIR = Path(__file__).resolve().parent.parent / ".log"
_LOG_CONTEXT: ContextVar[dict[str, object] | None] = ContextVar("log_context", default=None)


def setup_logging() -> None:
    level_name = os.getenv("LOG_LEVEL", "INFO").upper()
    level = getattr(logging, level_name, logging.INFO)

    _LOG_DIR.mkdir(parents=True, exist_ok=True)
    timestamp = datetime.now(timezone.utc).strftime("%Y%m%d_%H%M%S")
    log_path = _LOG_DIR / f"{timestamp}.log"

    formatter = logging.Formatter(
        fmt="%(asctime)s.%(msecs)03dZ | %(levelname)s | %(name)s | %(message)s",
        datefmt="%Y-%m-%dT%H:%M:%S",
    )
    formatter.converter = time.gmtime
    handlers = [logging.StreamHandler(), logging.FileHandler(log_path, encoding="utf-8")]
    for handler in handlers:
        handler.setFormatter(formatter)
    logging.basicConfig(
        level=level,
        handlers=handlers,
        # Uvicorn installs handlers before importing the application. Without
        # force=True, basicConfig becomes a no-op and runtime requests only
        # appear in the launch terminal instead of the intended log file.
        force=True,
    )


def format_log(event: str, **fields: object) -> str:
    parts = [f"event={event}"]
    for key, value in {**(_LOG_CONTEXT.get() or {}), **fields}.items():
        parts.append(f"{key}={value!r}")
    return " ".join(parts)


@contextmanager
def log_context(**fields: object) -> Iterator[None]:
    """Keep correlation fields isolated across tasks and asyncio.to_thread calls."""
    token = _LOG_CONTEXT.set({**(_LOG_CONTEXT.get() or {}), **fields})
    try:
        yield
    finally:
        _LOG_CONTEXT.reset(token)


@contextmanager
def log_stage(logger: logging.Logger, event: str, **fields: object) -> Iterator[dict[str, int]]:
    started_at = time.perf_counter()
    timing: dict[str, int] = {}
    logger.info(format_log(f"{event}.started", **fields))
    try:
        yield timing
    except BaseException as exc:
        timing["duration_ms"] = int((time.perf_counter() - started_at) * 1000)
        logger.warning(format_log(
            f"{event}.failed", **fields, **timing,
            error_type=type(exc).__name__, error_code=getattr(exc, "code", "INTERNAL_ERROR"),
        ))
        raise
    else:
        timing["duration_ms"] = int((time.perf_counter() - started_at) * 1000)
        logger.info(format_log(f"{event}.completed", **fields, **timing))
