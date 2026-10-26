"""Small real Go import check; writes only local evidence, never clears data."""
from __future__ import annotations
import argparse
import json
import mimetypes
import time
import urllib.request
import uuid
from datetime import datetime, timezone
from pathlib import Path


def request(url, *, data=None, method=None, headers=None):
    with urllib.request.urlopen(urllib.request.Request(url, data=data, method=method, headers=headers or {}), timeout=15) as response:
        return json.load(response)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("image", type=Path)
    parser.add_argument("--base", default="http://localhost:3000/api/v1")
    parser.add_argument("--analysis-wait", type=int, default=180)
    parser.add_argument("--local-only", action="store_true", help="Require external text and vision providers disabled before upload.")
    args = parser.parse_args()
    health = request("http://localhost:8001/internal/v1/health")
    if health.get("ocrBackend") != "paddleocr" or not health.get("ocrReady"):
        parser.error("ready local PaddleOCR is required; no upload performed")
    if args.local_only and (health.get("llmConfigured") or health.get("visionConfigured")):
        parser.error("external providers must be disabled for --local-only; no upload performed")
    boundary = uuid.uuid4().hex
    filename = args.image.name.replace('"', '')
    body = (f'--{boundary}\r\nContent-Disposition: form-data; name="sourceType"\r\n\r\nimage\r\n'
            f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="{filename}"\r\nContent-Type: {mimetypes.guess_type(filename)[0]}\r\n\r\n').encode() + args.image.read_bytes() + f"\r\n--{boundary}--\r\n".encode()
    started = time.perf_counter()
    imported = request(args.base + "/questions/import", data=body, method="POST", headers={"Content-Type": f"multipart/form-data; boundary={boundary}"})["data"]
    report = {"image": args.image.name, "health": health, "import": imported, "uploadMs": round((time.perf_counter()-started)*1000), "states": []}
    root = Path(__file__).resolve().parents[2]
    path = root / "logs" / ("paddle-import-" + datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ") + ".json")
    first_ocr = None
    while time.perf_counter() - started < args.analysis_wait:
        question = request(args.base + f"/questions/{imported['questionId']}")["data"]
        elapsed = round((time.perf_counter()-started)*1000)
        snapshot = {"atMs": elapsed, "ocrStatus": question["ocrStatus"], "analysisStatus": question["analysisStatus"], "stemLength": len(question["stem"]), "optionCount": len(question.get("options", [])), "qualityStatus": question.get("qualityStatus"), "processingStage": question.get("processingStage")}
        report["states"].append(snapshot)
        if first_ocr is None and question["stem"] and question["ocrStatus"] in {"completed", "needs_review"}:
            first_ocr = elapsed
            report["stemAvailableMs"] = first_ocr
            report["analysisAtStemAvailable"] = question["analysisStatus"]
        if question["analysisStatus"] in {"completed", "needs_review", "failed"} or question["ocrStatus"] == "failed":
            report["terminalMs"] = elapsed
            report["lastState"] = snapshot
            break
        path.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
        time.sleep(.25)
    report["lastState"] = report["states"][-1]
    report["scope"] = "Browser-facing Nginx -> Go -> database worker -> local PaddleOCR; API observation, not browser paint timing"
    path.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps({"report": str(path), "questionId": imported["questionId"], "stemAvailableMs": first_ocr, "lastState": report["lastState"]}, ensure_ascii=False))
    return 0 if first_ocr is not None else 1


if __name__ == "__main__":
    raise SystemExit(main())
