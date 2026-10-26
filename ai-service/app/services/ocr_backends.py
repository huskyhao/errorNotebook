from __future__ import annotations

import logging
import re
from dataclasses import dataclass, field
from typing import Protocol

from app.core.config import settings
from app.services.ai_errors import AIServiceError
from app.services.vision_service import MultimodalClient, build_multimodal_client

logger = logging.getLogger("app.services.ocr_backends")


@dataclass(frozen=True)
class OCRTextBlock:
    text: str
    confidence: float


@dataclass(frozen=True)
class OCRBackendResult:
    blocks: list[OCRTextBlock]
    engine: str
    timings: dict[str, int] = field(default_factory=dict)


class OCRBackend(Protocol):
    async def extract_text(self, *, file_bytes: bytes, filename: str, media_type: str) -> OCRBackendResult:
        ...


class VisionOCRBackend:
    def __init__(self, client: MultimodalClient) -> None:
        self._client = client

    async def extract_text(self, *, file_bytes: bytes, filename: str, media_type: str) -> OCRBackendResult:
        del filename
        content, _ = await self._client.create_structured_completion_with_image(
            image_bytes=file_bytes,
            media_type=media_type,
            system_prompt=(
                "你是严格的题目图片 OCR 转写器。只转写图片中实际可见的题干、公式、选项和必要图示文字；"
                "保持原有顺序与换行，不解题、不补全、不推断、不解释。忽略网页按钮、计时器等无关界面元素。"
                "只输出纯文本，不要 Markdown 代码块，也不要添加“识别结果”等前缀。"
            ),
            user_prompt="请逐行准确转写这张题目图片中的内容。无法辨认的局部写作 [无法识别]。",
        )
        text = _clean_vision_text(content)
        if not text:
            raise AIServiceError("OCR_EMPTY_RESULT", "vision OCR returned an empty result", True, 502)
        return OCRBackendResult(
            blocks=[OCRTextBlock(text=line, confidence=0.9) for line in text.splitlines() if line.strip()],
            engine="vision",
        )


class UnavailableOCRBackend:
    def __init__(self, code: str = "OCR_PROVIDER_UNAVAILABLE", message: str | None = None) -> None:
        self._code = code
        self._message = message or "未发现可用的真实 OCR：请配置 VISION_*，或安装 PaddleOCR 并设置 OCR_BACKEND=auto。"

    async def extract_text(self, *, file_bytes: bytes, filename: str, media_type: str) -> OCRBackendResult:
        del file_bytes, filename, media_type
        raise AIServiceError(
            self._code,
            self._message,
            False,
            503,
        )


class PaddleOCRBackend:
    def __init__(self) -> None:
        # One predictor, one dedicated thread: construction, warmup and inference
        # share thread affinity. Never run concurrent calls on this predictor.
        from concurrent.futures import ThreadPoolExecutor
        from threading import BoundedSemaphore

        self._executor = ThreadPoolExecutor(max_workers=1, thread_name_prefix="paddleocr")
        self._slots = BoundedSemaphore(max(1, settings.paddle_ocr_max_pending))
        self._initialization = None
        self._ocr = None
        self.ready = False
        self.error_code: str | None = None
        self.init_ms = 0
        self.download_ms = 0
        self.warmup_ms = 0
        self.models = [settings.paddle_ocr_det_model, settings.paddle_ocr_rec_model]

    async def initialize(self) -> None:
        import asyncio

        if self._initialization is None:
            self._initialization = self._executor.submit(self._initialize_sync)
        await asyncio.shield(asyncio.wrap_future(self._initialization))

    def _initialize_sync(self) -> None:
        import time

        try:
            from app.services.ocr_model_cache import ensure_models
            paths, self.download_ms = ensure_models(self.models)
            started = time.perf_counter()
            from paddleocr import PaddleOCR

            self._ocr = PaddleOCR(
                device="cpu",
                text_detection_model_name=self.models[0],
                text_recognition_model_name=self.models[1],
                text_detection_model_dir=paths[0],
                text_recognition_model_dir=paths[1],
                use_doc_orientation_classify=False,
                use_doc_unwarping=False,
                use_textline_orientation=False,
                text_det_limit_side_len=settings.paddle_ocr_det_limit,
                text_det_limit_type="max",
                text_recognition_batch_size=8,
                text_rec_score_thresh=0.0,
                enable_mkldnn=True,
                mkldnn_cache_capacity=5,
                cpu_threads=max(1, settings.paddle_ocr_cpu_threads),
            )
            self.init_ms = int((time.perf_counter() - started) * 1000)
            if settings.paddle_ocr_warmup:
                import numpy as np
                from PIL import Image, ImageDraw

                image = Image.new("RGB", (640, 160), "white")
                ImageDraw.Draw(image).text((20, 40), "OCR warmup 123 ABC", fill="black")
                warmup_started = time.perf_counter()
                list(self._ocr.predict(np.array(image)))
                self.warmup_ms = int((time.perf_counter() - warmup_started) * 1000)
            self.ready = True
            logger.info("paddleocr.ready models=%s device=cpu threads=%s init_ms=%s warmup_ms=%s", self.models, settings.paddle_ocr_cpu_threads, self.init_ms, self.warmup_ms)
        except Exception as exc:
            self.error_code = "OCR_INITIALIZATION_FAILED"
            logger.error("paddleocr.initialization_failed error_type=%s", type(exc).__name__)
            raise AIServiceError(self.error_code, "本地 PaddleOCR 初始化失败；请检查依赖、模型缓存权限和模型下载日志。", True, 503) from exc

    def close(self) -> None:
        self._executor.shutdown(wait=True, cancel_futures=True)

    async def extract_text(self, *, file_bytes: bytes, filename: str, media_type: str) -> OCRBackendResult:
        del filename, media_type
        import asyncio
        import contextvars
        import time

        await self.initialize()
        if not self._slots.acquire(blocking=False):
            raise AIServiceError("OCR_BUSY", "本地 OCR 队列已满，请稍后重试。", True, 429)
        queued_at = time.perf_counter()
        context = contextvars.copy_context()
        future = self._executor.submit(context.run, self._extract_sync, file_bytes, queued_at)
        # Release only when native inference actually ends, including cancelled HTTP requests.
        future.add_done_callback(lambda _: self._slots.release())
        return await asyncio.shield(asyncio.wrap_future(future))

    def _extract_sync(self, file_bytes: bytes, queued_at: float) -> OCRBackendResult:
        import io
        import time
        import numpy as np
        from PIL import Image, ImageOps, UnidentifiedImageError

        started = time.perf_counter()
        queue_ms = int((started - queued_at) * 1000)
        try:
            with Image.open(io.BytesIO(file_bytes)) as source:
                if source.width * source.height > 25_000_000:
                    raise AIServiceError("OCR_IMAGE_TOO_LARGE", "图片像素超过本地 OCR 的 2500 万限制，请裁剪后重试。", False, 413)
                image = ImageOps.exif_transpose(source).convert("RGB")
                # Keep ordinary screenshots legible to the lightweight detector.
                # Original bytes remain untouched for storage and later analysis.
                if settings.ocr_enable_preprocess and image.width < settings.paddle_ocr_det_limit / 1.1:
                    scale = min(settings.paddle_ocr_det_limit / image.width, 2.0)
                    image = image.resize((round(image.width * scale), round(image.height * scale)), Image.Resampling.LANCZOS)
                rgb = np.array(image)
        except (UnidentifiedImageError, OSError, ValueError) as exc:
            raise AIServiceError("OCR_INVALID_IMAGE", "图片无法解码，请重新上传有效图片。", False, 400) from exc
        inference_started = time.perf_counter()
        try:
            pages = list(self._ocr.predict(rgb[:, :, ::-1].copy()))
            blocks = [block for page in pages for block in _paddle_page_blocks(page)]
        except Exception as exc:
            logger.error("paddleocr.inference_failed error_type=%s", type(exc).__name__)
            raise AIServiceError("OCR_INFERENCE_FAILED", "本地 PaddleOCR 推理失败，请检查服务日志后重试。", True, 502) from exc
        if not blocks:
            raise AIServiceError("OCR_EMPTY_RESULT", "本地 PaddleOCR 未识别到文字，请裁剪、换清晰图片或人工录入。", False, 422)
        return OCRBackendResult(blocks=blocks, engine="paddleocr", timings={
            "queueMs": queue_ms,
            "inferenceMs": int((time.perf_counter() - inference_started) * 1000),
            "decodeMs": int((inference_started - started) * 1000),
        })


def _paddle_page_blocks(page: dict) -> list[OCRTextBlock]:
    """Restore rows from v3 rec_polys; join fragments, keep code indentation."""
    texts, scores, polygons = page["rec_texts"], page["rec_scores"], page["rec_polys"]
    if len(texts) != len(scores) or len(texts) != len(polygons):
        raise ValueError("inconsistent PaddleOCR output")
    fragments = []
    for text, score, polygon in zip(texts, scores, polygons):
        if not str(text).strip():
            continue
        xs, ys = [float(p[0]) for p in polygon], [float(p[1]) for p in polygon]
        fragments.append((min(xs), min(ys), max(xs), max(ys), str(text).strip(), float(score)))
    fragments.sort(key=lambda f: ((f[1] + f[3]) / 2, f[0]))
    rows: list[list[tuple]] = []
    for fragment in fragments:
        center = (fragment[1] + fragment[3]) / 2
        if rows and abs(center - (rows[-1][0][1] + rows[-1][0][3]) / 2) < 0.45 * min(fragment[3] - fragment[1], rows[-1][0][3] - rows[-1][0][1]):
            rows[-1].append(fragment)
        else:
            rows.append([fragment])
    left = min((f[0] for f in fragments), default=0)
    blocks = []
    for row in rows:
        row.sort(key=lambda f: f[0])
        char_width = max(4.0, (row[0][2] - row[0][0]) / max(1, len(row[0][4])))
        indent = min(32, max(0, round((row[0][0] - left) / char_width)))
        text = " " * indent + " ".join(f[4] for f in row)
        score = sum(f[5] * len(f[4]) for f in row) / sum(len(f[4]) for f in row)
        blocks.append(OCRTextBlock(text, score))
    return blocks


def build_ocr_backend() -> OCRBackend:
    requested = settings.ocr_backend.lower()
    if requested == "mock":
        return UnavailableOCRBackend(
            "OCR_BACKEND_UNSUPPORTED",
            "OCR_BACKEND=mock 已移除；请配置 VISION_*，或安装 PaddleOCR 后设置 OCR_BACKEND=auto。",
        )

    if requested in {"auto", "vision"}:
        client = build_multimodal_client()
        if client is not None:
            return VisionOCRBackend(client)
        if requested == "vision":
            return UnavailableOCRBackend()

    if requested in {"auto", "paddleocr"}:
        try:
            return PaddleOCRBackend()
        except Exception as exc:
            logger.warning("real OCR backend is unavailable: %s", exc.__class__.__name__)
            return UnavailableOCRBackend()

    logger.warning("unsupported OCR_BACKEND=%s", requested)
    return UnavailableOCRBackend(
        "OCR_BACKEND_INVALID",
        "OCR_BACKEND 配置无效；可使用 auto、vision 或 paddleocr。",
    )


def _clean_vision_text(content: str) -> str:
    text = content.strip()
    if text.startswith("```") and text.endswith("```"):
        lines = text.splitlines()
        if len(lines) >= 2:
            lines = lines[1:-1]
            text = "\n".join(lines).strip()
    return text


def has_diagram_hint(raw_text: str) -> bool:
    patterns = [
        r"如图",
        r"下图",
        r"上图",
        r"图示",
        r"图中",
        r"示意图",
        r"流程图",
        r"结构图",
        r"原理图",
        r"架构图",
        r"框架图",
        r"时序图",
        r"状态图",
        r"电路图",
        r"曲线图",
        r"折线图",
        r"拓扑",
        r"二叉树",
        r"链表",
        r"网络图",
        r"有向图",
        r"无向图",
        r"邻接表",
        r"邻接矩阵",
        r"散列表",
        r"流水线",
        r"存储结构",
        r"地址映射",
        r"页表",
        r"指令流程",
        r"状态转换",
        r"状态机",
        r"总线结构",
    ]
    return any(re.search(pattern, raw_text) for pattern in patterns)


def _guess_suffix(filename: str) -> str:
    if "." in filename:
        return "." + filename.rsplit(".", 1)[1]
    return ".png"
