from __future__ import annotations

import logging
import time

from app.core.logging import format_log, log_context, log_stage
from app.schemas.ocr import OCRResponse
from app.services.ocr_backends import build_ocr_backend
from app.services.question_structure_refiner import QuestionStructureRefiner
from app.services.question_structurer import QuestionStructurer

logger = logging.getLogger("app.services.ocr")


class OCRService:
    def __init__(self) -> None:
        self._backend = build_ocr_backend()
        self._structurer = QuestionStructurer()
        self._refiner = QuestionStructureRefiner()

    @property
    def backend_name(self) -> str:
        name = self._backend.__class__.__name__.replace("Backend", "").lower()
        return {"visionocr": "vision", "unavailableocr": "unavailable"}.get(name, name)

    async def initialize(self) -> None:
        if hasattr(self._backend, "initialize"):
            await self._backend.initialize()

    def close(self) -> None:
        if hasattr(self._backend, "close"):
            self._backend.close()

    @property
    def backend_details(self) -> dict:
        return {
            "ocrBackend": self.backend_name,
            "ocrReady": getattr(self._backend, "ready", self.backend_name != "unavailable"),
            "ocrModels": getattr(self._backend, "models", []),
            "ocrInitMs": getattr(self._backend, "init_ms", 0),
            "ocrDownloadMs": getattr(self._backend, "download_ms", 0),
            "ocrWarmupMs": getattr(self._backend, "warmup_ms", 0),
            "ocrErrorCode": getattr(self._backend, "error_code", None),
        }

    async def parse_document(
        self,
        *,
        question_id: int,
        filename: str,
        source_type: str,
        trace_id: str,
        media_type: str,
        file_bytes: bytes,
    ) -> OCRResponse:
        with log_context(trace_id=trace_id, question_id=question_id):
            with log_stage(logger, "ocr.pipeline", backend=self.backend_name):
                return await self._parse_document(
                    question_id=question_id, filename=filename, source_type=source_type,
                    trace_id=trace_id, media_type=media_type, file_bytes=file_bytes,
                )

    async def _parse_document(
        self, *, question_id: int, filename: str, source_type: str,
        trace_id: str, media_type: str, file_bytes: bytes,
    ) -> OCRResponse:
        logger.info(
            format_log(
                "ocr.started",
                trace_id=trace_id,
                question_id=question_id,
                filename=filename,
                source_type=source_type,
                media_type=media_type,
                backend=self.backend_name,
                size_bytes=len(file_bytes),
            )
        )

        started_at = time.perf_counter()

        with log_stage(logger, "ocr.backend", backend=self.backend_name) as backend_timing:
            backend_result = await self._backend.extract_text(
                file_bytes=file_bytes, filename=filename, media_type=media_type,
            )
        with log_stage(logger, "ocr.structure"):
            structured = self._structurer.structure(
                source_type=source_type, filename=filename, ocr_result=backend_result,
            )
        refine_calls = int(
            isinstance(self._refiner, QuestionStructureRefiner)
            and self._refiner._client is not None
            and self._refiner._should_refine(structured)
        )
        with log_stage(logger, "ocr.refine") as refine_timing:
            structured = await self._refiner.refine(
                source_type=source_type, filename=filename, result=structured,
            )

        sq = structured.structured_question

        ocr_ms = int((time.perf_counter() - started_at) * 1000)
        response = OCRResponse(
            traceId=trace_id,
            questionId=question_id,
            status="completed",
            rawText=structured.raw_text,
            structuredQuestion=structured.structured_question,
            warnings=structured.warnings,
            ocrBackend=backend_result.engine,
            ocrModels=getattr(self._backend, "models", []),
            ocrConfidence=self._structurer._average_confidence(backend_result),
            textBlocks=[{"text": b.text, "confidence": b.confidence} for b in backend_result.blocks],
            cost={
                "ocrMs": ocr_ms,
                "parserMs": structured.parser_ms,
                "backendMs": backend_timing["duration_ms"],
                "refineMs": refine_timing["duration_ms"],
                "refineCalls": refine_calls,
                **backend_result.timings,
            },
        )
        logger.info(
            format_log(
                "ocr.completed",
                trace_id=trace_id,
                question_id=question_id,
                backend=self.backend_name,
                ocr_ms=ocr_ms,
                parser_ms=structured.parser_ms,
                backend_ms=backend_timing["duration_ms"],
                refine_ms=refine_timing["duration_ms"],
                warnings=structured.warnings,
                stem_len=len(structured.structured_question.stem),
                has_diagram=sq.metadata.hasDiagram,
                diagram_desc_len=len(sq.diagramDescription) if sq.diagramDescription else 0,
            )
        )
        logger.info(
            format_log(
                "ocr.result",
                trace_id=trace_id,
                question_id=question_id,
                question_type=structured.structured_question.questionType,
                options_count=len(structured.structured_question.options),
                diagram_description_length=len(structured.structured_question.diagramDescription or ""),
            )
        )
        return response
