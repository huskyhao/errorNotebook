import asyncio
import logging
import unittest
from types import SimpleNamespace
from unittest.mock import Mock, patch

from app.core.logging import format_log
from app.services.ai_errors import AIServiceError
from app.services.ocr_backends import OCRBackendResult, OCRTextBlock
from app.services.ocr_service import OCRService
from app.services.question_structurer import QuestionStructurer


class _Backend:
    async def extract_text(self, **kwargs):
        await asyncio.sleep(0)
        # Compute the log in the thread, just like the real HTTP clients do.
        await asyncio.to_thread(lambda: logging.getLogger("app.fixture").info(format_log("fixture.provider")))
        return OCRBackendResult(
            blocks=[OCRTextBlock(text="private question text", confidence=0.95)], engine="fixture",
        )


class _Refiner:
    async def refine(self, **kwargs):
        await asyncio.sleep(0)
        return kwargs["result"]


class OCRObservabilityTest(unittest.IsolatedAsyncioTestCase):
    def make_service(self, backend=None):
        with (
            patch("app.services.ocr_service.build_ocr_backend", return_value=backend or _Backend()),
            patch("app.services.ocr_service.QuestionStructureRefiner", return_value=_Refiner()),
        ):
            return OCRService()

    async def parse(self, service, question_id):
        return await service.parse_document(
            question_id=question_id, trace_id=f"trace-{question_id}", filename="case.png",
            source_type="image", media_type="image/png", file_bytes=b"private image bytes",
        )

    async def test_concurrent_requests_keep_trace_in_worker_threads_without_logging_content(self):
        service = self.make_service()
        with self.assertLogs("app", level="INFO") as logs:
            responses = await asyncio.gather(self.parse(service, 1), self.parse(service, 2))
        provider_logs = [line for line in logs.output if "event=fixture.provider " in line]
        self.assertEqual(len(provider_logs), 2)
        for question_id in (1, 2):
            self.assertTrue(any(
                f"trace_id='trace-{question_id}' question_id={question_id}" in line
                for line in provider_logs
            ))
        for response in responses:
            for field in ("ocrMs", "backendMs", "parserMs", "refineMs"):
                self.assertGreaterEqual(response.cost[field], 0)
        self.assertNotIn("private question text", "\n".join(logs.output))
        self.assertNotIn("private image bytes", "\n".join(logs.output))
        self.assertEqual(format_log("outside"), "event=outside")

    async def test_failure_records_stage_and_safe_code_and_preserves_error(self):
        class FailingBackend:
            async def extract_text(self, **kwargs):
                raise AIServiceError("PROVIDER_TIMEOUT", "sensitive provider response", True, 504)

        with self.assertLogs("app", level="INFO") as logs:
            with self.assertRaises(AIServiceError) as raised:
                await self.parse(self.make_service(FailingBackend()), 3)
        self.assertEqual(raised.exception.code, "PROVIDER_TIMEOUT")
        output = "\n".join(logs.output)
        self.assertIn("event=ocr.backend.failed", output)
        self.assertIn("error_code='PROVIDER_TIMEOUT'", output)
        self.assertIn("duration_ms=", output)
        self.assertNotIn("sensitive provider response", output)
        self.assertEqual(format_log("outside"), "event=outside")

    def test_parser_cost_uses_elapsed_time(self):
        clock = SimpleNamespace(perf_counter=Mock(side_effect=[1.0, 1.125]))
        with patch("app.services.question_structurer.time", clock):
            result = QuestionStructurer().structure(
                source_type="image", filename="case.png",
                ocr_result=OCRBackendResult(blocks=[OCRTextBlock("题干", 0.95)], engine="fixture"),
            )
        self.assertEqual(result.parser_ms, 125)
