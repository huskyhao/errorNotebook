"""Measure a running internal OCR endpoint; keep question contents off stdout."""

from __future__ import annotations

import argparse
import json
import math
import statistics
import threading
from concurrent.futures import ThreadPoolExecutor, as_completed
import mimetypes
import time
import urllib.error
import urllib.request
import uuid
from datetime import datetime, timezone
from pathlib import Path


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("images", nargs="+", type=Path)
    parser.add_argument("--url", default="http://127.0.0.1:8001/internal/v1/ocr/parse")
    parser.add_argument("--repeat", type=int, default=1)
    parser.add_argument("--timeout", type=float, default=180)
    parser.add_argument("--label", default="baseline")
    parser.add_argument("--concurrency", type=int, default=1)
    parser.add_argument("--expected-backend", help="Abort before uploading unless health confirms this ready backend.")
    parser.add_argument("--save-responses", action="store_true", help="Save full OCR responses locally under ignored case/.results/.")
    args = parser.parse_args()
    if args.repeat < 1 or args.timeout <= 0 or not 1 <= args.concurrency <= 4:
        parser.error("repeat and timeout must be positive")

    root = Path(__file__).resolve().parents[2]
    run_id = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ") + "-" + uuid.uuid4().hex[:6]
    report_path = root / "logs" / f"ocr-benchmark-{run_id}.json"
    response_dir = root / "case" / ".results" / run_id
    report_path.parent.mkdir(exist_ok=True)
    if args.save_responses:
        response_dir.mkdir(parents=True, exist_ok=True)
    report = {"runId": run_id, "label": args.label, "scope": "Sequential AI HTTP OCR; excludes Go queue and browser", "samples": []}
    health_url = args.url.rsplit("/ocr/parse", 1)[0] + "/health"
    with urllib.request.urlopen(health_url, timeout=10) as response:
        report["health"] = json.load(response)
    if args.expected_backend and (report["health"].get("ocrBackend") != args.expected_backend or not report["health"].get("ocrReady")):
        parser.error("actual ready backend does not match --expected-backend; no image was uploaded")
    report["concurrency"] = args.concurrency
    report["scope"] = "AI HTTP OCR only; excludes Go queue, browser and subsequent analysis"
    images = []
    for candidate in args.images:
        images.extend(sorted((p for p in candidate.iterdir() if p.suffix.lower() in {".jpg", ".jpeg", ".png"}), key=lambda p: (int(p.stem) if p.stem.isdigit() else 99999, p.name)) if candidate.is_dir() else [candidate])
    probes, stop = [], threading.Event()
    def probe_health():
        while not stop.wait(0.2):
            started = time.perf_counter()
            try:
                with urllib.request.urlopen(health_url, timeout=3) as response:
                    ok = response.status == 200
            except (OSError, urllib.error.URLError):
                ok = False
            probes.append({"ok": ok, "ms": round((time.perf_counter() - started) * 1000, 2)})
    probe_thread = threading.Thread(target=probe_health, daemon=True)
    probe_thread.start()
    def run_sample(index, repeat, image_path):
        path = image_path.resolve()
        image_bytes = path.read_bytes()
        media_type = mimetypes.guess_type(path.name)[0]
        if not media_type or not media_type.startswith("image/"):
            parser.error(f"unsupported image: {path.name}")
        trace_id = f"benchmark-{run_id}-{index}"
        boundary = uuid.uuid4().hex
        fields = {"question_id": str(91000 + index), "source_type": "image", "trace_id": trace_id}
        chunks = [
            f'--{boundary}\r\nContent-Disposition: form-data; name="{key}"\r\n\r\n{value}\r\n'.encode()
            for key, value in fields.items()
        ]
        filename = path.name.replace('"', "").replace("\r", "").replace("\n", "")
        chunks.extend([
            f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="{filename}"\r\nContent-Type: {media_type}\r\n\r\n'.encode(),
            image_bytes, f"\r\n--{boundary}--\r\n".encode(),
        ])
        sample = {
            "file": str(path.relative_to(root)) if path.is_relative_to(root) else path.name,
            "repeat": repeat, "traceId": trace_id, "bytes": len(image_bytes),
            "startedAt": datetime.now(timezone.utc).isoformat(),
        }
        print(json.dumps({"event": "sample.started", **sample}, ensure_ascii=False), flush=True)
        request = urllib.request.Request(
            args.url, data=b"".join(chunks), method="POST",
            headers={"Content-Type": f"multipart/form-data; boundary={boundary}", "X-Trace-Id": trace_id},
        )
        started_at = time.perf_counter()
        try:
            with urllib.request.urlopen(request, timeout=args.timeout) as response:
                payload = json.load(response)
            question = payload["structuredQuestion"]
            sample.update({
                "status": payload["status"], "cost": payload["cost"],
                "questionType": question["questionType"], "stemLength": len(question["stem"]),
                "optionCount": len(question["options"]), "warnings": payload["warnings"],
                "extractionMethod": question["metadata"].get("extractionMethod"),
                "confidence": payload.get("ocrConfidence", question["metadata"].get("ocrConfidence")),
                "structureConfidence": question["metadata"].get("ocrConfidence"),
                "models": report["health"].get("ocrModels", []),
            })
            if args.save_responses:
                output_path = response_dir / f"{index}-{path.stem}.json"
                output_path.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
                sample["responseFile"] = str(output_path.relative_to(root))
        except urllib.error.HTTPError as exc:
            try:
                detail = json.loads(exc.read()).get("detail", {})
            except (ValueError, TypeError):
                detail = {}
            sample.update({
                "status": "failed", "httpStatus": exc.code,
                "errorCode": detail.get("code", "HTTP_ERROR") if isinstance(detail, dict) else "HTTP_ERROR",
            })
        except (urllib.error.URLError, TimeoutError, ValueError, KeyError) as exc:
            sample.update({"status": "failed", "errorCode": type(exc).__name__})
        sample["clientMs"] = int((time.perf_counter() - started_at) * 1000)
        print(json.dumps({"event": "sample.completed", **sample}, ensure_ascii=False), flush=True)
        return sample
    try:
        with ThreadPoolExecutor(max_workers=args.concurrency) as executor:
            futures = [executor.submit(run_sample, index, repeat, path) for index, (repeat, path) in enumerate(((r, p) for r in range(1, args.repeat + 1) for p in images), 1)]
            for future in as_completed(futures):
                report["samples"].append(future.result())
                report_path.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    finally:
        stop.set()
        probe_thread.join(timeout=4)
    failures = sum(s["status"] == "failed" for s in report["samples"])
    def stats(values):
        values = sorted(values)
        return {"n": len(values), "mean": statistics.mean(values), "median": statistics.median(values), "max": max(values), "p95NearestRank": values[math.ceil(len(values) * .95) - 1]} if values else None
    report["summary"] = {"failures": failures, "clientMs": stats([s["clientMs"] for s in report["samples"]]), "ocrMs": stats([s["cost"]["ocrMs"] for s in report["samples"] if "cost" in s]), "healthProbeMs": stats([p["ms"] for p in probes]), "healthProbeFailures": sum(not p["ok"] for p in probes)}
    report_path.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps({"report": str(report_path), **report["summary"]}), flush=True)
    return 1 if failures else 0


if __name__ == "__main__":
    raise SystemExit(main())
