"""Download the two official inference models once; never upload image data."""
from __future__ import annotations

import logging
import os
import re
import shutil
import tarfile
import tempfile
import time
import urllib.request
from pathlib import Path

logger = logging.getLogger("app.services.ocr_model_cache")
_BASE = "https://paddle-model-ecology.bj.bcebos.com/paddlex/official_inference_model/paddle3.0.0"


def ensure_models(names: list[str]) -> tuple[list[str], int]:
    root = Path(os.environ.get("PADDLE_PDX_CACHE_HOME", str(Path.home() / ".paddlex"))) / "official_models"
    root.mkdir(parents=True, exist_ok=True)
    paths, download_ms = [], 0
    for name in names:
        if not re.fullmatch(r"[A-Za-z0-9_-]+", name):
            raise ValueError("invalid official model name")
        target = root / name
        required = ("inference.json", "inference.pdiparams", "inference.yml")
        if not all((target / f).is_file() for f in required):
            started = time.perf_counter()
            logger.info("paddleocr.model_download.started model=%s", name)
            with tempfile.TemporaryDirectory(prefix="download-", dir=root) as temporary:
                directory = Path(temporary)
                archive = directory / "model.tar"
                with urllib.request.urlopen(f"{_BASE}/{name}_infer.tar", timeout=120) as response, archive.open("wb") as output:
                    shutil.copyfileobj(response, output)
                unpack = directory / "unpack"
                with tarfile.open(archive) as bundle:
                    bundle.extractall(unpack, filter="data")
                candidates = [p.parent for p in unpack.rglob("inference.json") if all((p.parent / f).is_file() for f in required)]
                if len(candidates) != 1:
                    raise ValueError("incomplete official inference model")
                # An incomplete directory from a failed run is kept for diagnosis.
                if target.exists():
                    target.rename(root / f"{name}.incomplete-{time.time_ns()}")
                candidates[0].rename(target)
            elapsed = int((time.perf_counter() - started) * 1000)
            download_ms += elapsed
            logger.info("paddleocr.model_download.completed model=%s duration_ms=%s", name, elapsed)
        else:
            logger.info("paddleocr.model_cache.hit model=%s", name)
        paths.append(str(target))
    return paths, download_ms
