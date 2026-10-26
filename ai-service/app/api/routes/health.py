from __future__ import annotations

from fastapi import APIRouter

from app.core.config import settings
from app.schemas.common import HealthResponse
from app.api.routes.ocr import ocr_service
from fastapi.responses import JSONResponse

router = APIRouter()


@router.get("/health", response_model=HealthResponse)
async def health() -> HealthResponse:
    details = ocr_service.backend_details
    if settings.ocr_backend == "paddleocr" and not details["ocrReady"]:
        return JSONResponse(status_code=503, content={"status": "degraded", **details})
    return HealthResponse(
        status="ok",
        **details,
        llmBackend="openai_compatible" if settings.openai_enabled else "not_configured",
        llmConfigured=settings.openai_enabled,
        llmModel=settings.openai_model or None,
        visionBackend="openai_compatible" if settings.vision_enabled else "not_configured",
        visionConfigured=settings.vision_enabled,
        visionModel=settings.vision_model if settings.vision_enabled else None,
    )
