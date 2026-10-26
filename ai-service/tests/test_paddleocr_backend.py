import asyncio
import threading
import unittest
from types import SimpleNamespace
from unittest.mock import patch

from app.services.ai_errors import AIServiceError
from app.services.ocr_backends import PaddleOCRBackend, _paddle_page_blocks, OCRBackendResult, OCRTextBlock


class PaddleBackendTest(unittest.IsolatedAsyncioTestCase):
    async def test_native_work_does_not_block_event_loop_and_queue_is_bounded(self):
        configuration = SimpleNamespace(paddle_ocr_max_pending=1, paddle_ocr_det_model="det", paddle_ocr_rec_model="rec")
        with patch("app.services.ocr_backends.settings", configuration):
            backend = PaddleOCRBackend()
        entered, release = threading.Event(), threading.Event()
        def initialize():
            backend.ready = True
        def infer(*args):
            entered.set()
            release.wait(2)
            return OCRBackendResult([OCRTextBlock("text", .8)], "paddleocr")
        backend._initialize_sync = initialize
        backend._extract_sync = infer
        task = asyncio.create_task(backend.extract_text(file_bytes=b"", filename="x", media_type="image/png"))
        try:
            for _ in range(100):
                if entered.is_set():
                    break
                await asyncio.sleep(.005)
            self.assertTrue(entered.is_set())
            with self.assertRaises(AIServiceError) as raised:
                await backend.extract_text(file_bytes=b"", filename="x", media_type="image/png")
            self.assertEqual(raised.exception.code, "OCR_BUSY")
            # A cancelled HTTP coroutine must not free a running predictor slot.
            task.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await task
            with self.assertRaises(AIServiceError):
                await backend.extract_text(file_bytes=b"", filename="x", media_type="image/png")
        finally:
            release.set()
            backend.close()

    def test_v3_fragments_restore_reading_order_and_real_scores(self):
        def box(x, y, width):
            return [[x, y], [x + width, y], [x + width, y + 20], [x, y + 20]]
        blocks = _paddle_page_blocks({
            "rec_texts": ["tail", "content", "A.", "stem"],
            "rec_scores": [.5, .8, 1., .9],
            "rec_polys": [box(30, 80, 40), box(50, 40, 70), box(10, 40, 20), box(10, 0, 40)],
        })
        self.assertEqual([b.text.strip() for b in blocks], ["stem", "A. content", "tail"])
        self.assertAlmostEqual(blocks[1].confidence, (2 + 7 * .8) / 9)
        self.assertTrue(blocks[2].text.startswith("  "))

    async def test_initialization_failure_stays_explicit_and_is_not_retried_per_image(self):
        configuration = SimpleNamespace(paddle_ocr_max_pending=1, paddle_ocr_det_model="det", paddle_ocr_rec_model="rec")
        with patch("app.services.ocr_backends.settings", configuration):
            backend = PaddleOCRBackend()
        calls = []
        def fail():
            calls.append(1)
            raise AIServiceError("OCR_INITIALIZATION_FAILED", "missing models", True, 503)
        backend._initialize_sync = fail
        try:
            for _ in range(2):
                with self.assertRaises(AIServiceError):
                    await backend.extract_text(file_bytes=b"", filename="x", media_type="image/png")
            self.assertEqual(len(calls), 1)
            self.assertFalse(backend.ready)
        finally:
            backend.close()
