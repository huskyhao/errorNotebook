from __future__ import annotations

from pydantic import BaseModel


class HealthResponse(BaseModel):
    status: str
    ocrBackend: str
    ocrReady: bool = False
    ocrModels: list[str] = []
    ocrInitMs: int = 0
    ocrDownloadMs: int = 0
    ocrWarmupMs: int = 0
    ocrErrorCode: str | None = None
    llmBackend: str
    llmConfigured: bool
    llmModel: str | None = None
    visionBackend: str
    visionConfigured: bool
    visionModel: str | None = None
