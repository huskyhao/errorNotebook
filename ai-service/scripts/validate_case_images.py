"""Validate the real OCR-to-analysis flow against local, ignored case images.

This script intentionally never enables a mock provider. It reports concise,
safe summaries so local sample questions can be used for acceptance checks
without writing their contents to the repository or logs.
"""

from __future__ import annotations

import argparse
import asyncio
import json
import mimetypes
import sys
import uuid
from pathlib import Path

SERVICE_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(SERVICE_ROOT))

from app.schemas.analysis import AnalysisRequest  # noqa: E402
from app.core.config import settings  # noqa: E402
from app.services.ai_errors import AIServiceError  # noqa: E402
from app.services.analysis_service import AnalysisService  # noqa: E402
from app.services.ocr_service import OCRService  # noqa: E402
from app.services.openai_client import OpenAICompatibleError  # noqa: E402


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Use actual local question images to validate OCR and analysis.")
    parser.add_argument("images", nargs="+", type=Path, help="One or more local question-image paths.")
    parser.add_argument("--skip-analysis", action="store_true", help="Validate OCR only; do not call the analysis model.")
    parser.add_argument(
        "--verify-unconfigured",
        action="store_true",
        help="Disable providers in memory and verify real case files fail with explicit configuration errors without network calls.",
    )
    return parser.parse_args()


def preview(value: str, limit: int = 80) -> str:
    normalized = " ".join(value.split())
    return normalized[:limit] + ("…" if len(normalized) > limit else "")


async def validate_image(
    image_path: Path,
    *,
    question_id: int,
    ocr_service: OCRService,
    analysis_service: AnalysisService,
    skip_analysis: bool,
) -> dict[str, object]:
    path = image_path.resolve()
    if not path.is_file():
        raise FileNotFoundError(f"case image does not exist: {path}")
    media_type, _ = mimetypes.guess_type(path.name)
    if media_type not in {"image/jpeg", "image/png", "image/webp", "image/gif", "image/bmp"}:
        raise ValueError(f"unsupported image type: {path.suffix or '<none>'}")

    image_bytes = path.read_bytes()
    trace_id = f"case-{uuid.uuid4().hex}"
    ocr = await ocr_service.parse_document(
        question_id=question_id,
        filename=path.name,
        source_type="image",
        trace_id=trace_id,
        media_type=media_type,
        file_bytes=image_bytes,
    )
    question = ocr.structuredQuestion
    summary: dict[str, object] = {
        "file": path.name,
        "ocr": {
            "status": ocr.status,
            "rawTextLength": len(ocr.rawText),
            "questionType": question.questionType,
            "optionCount": len(question.options),
            "stemPreview": preview(question.stem),
            "warnings": ocr.warnings,
            "cost": ocr.cost,
        },
    }
    if skip_analysis:
        return summary

    analysis = await analysis_service.analyze_question(
        AnalysisRequest(
            traceId=trace_id,
            questionId=question_id,
            question=question,
            context={"source": "case-validation"},
        ),
        image_bytes=image_bytes,
        media_type=media_type,
    )
    summary["analysis"] = {
        "status": analysis.status,
        "answerPreview": preview(analysis.analysis.answer),
        "knowledgePointCount": len(analysis.analysis.knowledgePoints),
        "warningCount": len(analysis.warnings),
        "warnings": analysis.warnings,
        "cost": analysis.cost,
    }
    return summary


async def main() -> int:
    args = parse_args()
    if args.verify_unconfigured:
        # Force the same state as a fresh deployment with no provider. This is
        # an offline safety check; no image bytes can leave this process.
        object.__setattr__(settings, "ocr_backend", "vision")
        object.__setattr__(settings, "vision_base_url", "")
        object.__setattr__(settings, "vision_api_key", "")
        object.__setattr__(settings, "openai_base_url", "")
        object.__setattr__(settings, "openai_api_key", "")
        object.__setattr__(settings, "openai_model", "")
    ocr_service = OCRService()
    analysis_service = AnalysisService()
    results: list[dict[str, object]] = []
    failures: list[dict[str, object]] = []
    for index, image_path in enumerate(args.images, start=1):
        try:
            results.append(
                await validate_image(
                    image_path,
                    question_id=90_000 + index,
                    ocr_service=ocr_service,
                    analysis_service=analysis_service,
                    skip_analysis=args.skip_analysis,
                )
            )
        except (AIServiceError, OpenAICompatibleError) as exc:
            failures.append({
                "file": image_path.name,
                "code": exc.code,
                "message": exc.message,
                "retryable": exc.retryable,
            })
        except (FileNotFoundError, ValueError) as exc:
            failures.append({"file": image_path.name, "code": "INVALID_CASE_IMAGE", "message": str(exc), "retryable": False})

    print(json.dumps({"results": results, "failures": failures}, ensure_ascii=False, indent=2))
    if args.verify_unconfigured:
        expected_codes = {"OCR_PROVIDER_UNAVAILABLE", "OCR_BACKEND_UNSUPPORTED"}
        return 0 if failures and all(item["code"] in expected_codes for item in failures) else 1
    return 1 if failures else 0


if __name__ == "__main__":
    raise SystemExit(asyncio.run(main()))
