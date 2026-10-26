from __future__ import annotations

import re
import time
from dataclasses import dataclass
from enum import Enum, auto

from app.schemas.question import OptionItem, QuestionAsset, QuestionMetadata, StructuredQuestion
from app.services.ocr_backends import OCRBackendResult, has_diagram_hint
from app.services.question_type_prompts import infer_question_type
from app.core.config import settings


# Matches option lines with common OCR noise, such as "OA.", "O B.5" or "D。以上都不正确".
_OPTION_LINE_PATTERN = re.compile(r"^\s*(?P<noise>[Oo0〇○()（）•●\-]+\s*)?(?P<key>[A-Da-d])\s*(?P<sep>[\.、．:：。，,])?\s*(?P<content>.*)$")
# Blurred screenshot watermarks can share a detected row with a real option.
# Only recognize this narrow decoration signature; never infer a missing label.
_WATERMARK_OPTION = re.compile(r"^[A-Za-z()（）√ ]{1,16}[ \t]+(?=[A-D][.．、:：。])")
_NOISE_ONLY_PATTERN = re.compile(r"^[Oo0〇○\.\s。．]+$")

# Common exam-player chrome that OCR may concatenate with the question stem.
# Each pattern is anchored so legitimate numbers inside a stem are preserved.
_QUESTION_UI_PREFIX_PATTERNS = (
    re.compile(r"^(?:[<‹←]\s*)?(?:倒计时|剩余时间|剩余)\s*[:：]?\s*\d{1,2}:\d{2}(?::\d{2})?\s*"),
    re.compile(r"^\d{1,4}\s*/\s*\d{1,4}\s*"),
    re.compile(r"^(?:单选题|多选题|判断题|填空题|简答题|计算题|主观题)\s*"),
    re.compile(
        r"^[（(]\s*(?:"
        r"分值\s*[:：]?\s*\d+(?:\.\d+)?\s*分?"
        r"(?:\s*[,，;；]\s*难度\s*[:：]?\s*[^）)]{1,8})?"
        r"|难度\s*[:：]?\s*[^）)]{1,8}"
        r")\s*[）)]\s*"
    ),
    re.compile(
        r"^分值\s*[:：]?\s*\d+(?:\.\d+)?\s*分?"
        r"(?:\s*[,，;；]\s*难度\s*[:：]?\s*\S{1,8})?\s*"
    ),
    re.compile(r"^难度\s*[:：]?\s*(?:易|中|难|简单|中等|困难)\s*"),
    re.compile(r"^第\s*\d{1,4}\s*题\s*"),
)


def strip_question_ui_prefix(text: str) -> tuple[str, bool]:
    """Remove leading exam UI metadata without touching the raw OCR evidence."""
    value = text.strip()
    if value in {"上一题", "下一题"}:
        return "", True
    changed = False
    while value:
        previous = value
        for pattern in _QUESTION_UI_PREFIX_PATTERNS:
            value = pattern.sub("", value, count=1).strip()
        if value == previous:
            break
        changed = True
    return value, changed


class _ParseState(Enum):
    SCANNING = auto()
    PENDING_OPTION = auto()


@dataclass(frozen=True)
class StructuredQuestionResult:
    raw_text: str
    structured_question: StructuredQuestion
    warnings: list[str]
    parser_ms: int


class QuestionStructurer:
    def structure(
        self,
        *,
        source_type: str,
        filename: str,
        ocr_result: OCRBackendResult,
    ) -> StructuredQuestionResult:
        started_at = time.perf_counter()
        raw_text = "\n".join(block.text for block in ocr_result.blocks if block.text.strip()).strip()
        confidence = self._average_confidence(ocr_result)
        warnings: list[str] = []
        option_items: list[OptionItem] = []
        stem_lines: list[str] = []

        state = _ParseState.SCANNING
        pending_key = ""
        pending_content: list[str] = []

        lines = raw_text.splitlines()
        for index, line in enumerate(lines):
            if re.match(r"^\s*\d{1,4}\s*/\s*\d{1,4}\s*(?:单选题|多选题|判断题)", line):
                # A strong exam header establishes that preceding device clock,
                # navigation and toolbar fragments are UI, not question text.
                if index:
                    warnings.append("ocr_exam_ui_noise_removed")
                lines = lines[index:]
                break

        for line in lines:
            stripped = line.strip()
            if not stripped:
                continue

            stripped, ui_noise_removed = strip_question_ui_prefix(stripped)
            if ui_noise_removed:
                warnings.append("ocr_exam_ui_noise_removed")
            if not stripped:
                continue

            option_match = self._match_option_line(stripped, allow_lowercase=bool(option_items))
            if option_match:
                key, content = option_match
                if state == _ParseState.PENDING_OPTION:
                    option_items.append(self._build_option(pending_key, pending_content))
                    pending_content = []
                pending_key = key
                if content:
                    option_items.append(OptionItem(key=key, content=content))
                    pending_key = ""
                    state = _ParseState.SCANNING
                else:
                    state = _ParseState.PENDING_OPTION
                continue

            if self._is_noise_only(stripped):
                warnings.append("ocr_option_noise_removed")
                continue

            # Not an option line
            if state == _ParseState.PENDING_OPTION:
                pending_content.append(stripped)
            else:
                if option_items:
                    # Text following an already completed option may be its
                    # wrapped continuation. Four labels alone do not prove
                    # the option boundaries are complete.
                    warnings.append("options_incomplete")
                # Keep position-derived indentation for code in local OCR.
                stem_lines.append(line.rstrip() if ocr_result.engine == "paddleocr" and not ui_noise_removed else stripped)

        # Flush any pending option at end
        if state == _ParseState.PENDING_OPTION:
            option_items.append(self._build_option(pending_key, pending_content))

        option_items = [item for item in option_items if item.content.strip()]
        question_type = infer_question_type("\n".join(stem_lines), raw_text, bool(option_items))

        choice_requires_options = question_type in {"single_choice", "multiple_choice"}
        if choice_requires_options and len(option_items) == 0:
            warnings.append("options_not_detected")
        elif choice_requires_options:
            missing = self._missing_option_keys(option_items)
            keys = [item.key for item in option_items]
            if missing or len(keys) != len(set(keys)):
                warnings.append("options_incomplete")
            if missing:
                warnings.append("missing_options_" + "".join(missing))

        if confidence is not None and confidence < settings.ocr_low_confidence_threshold:
            warnings.append("ocr_low_confidence")

        if ocr_result.engine == "paddleocr":
            if re.search(r"\b(?:typedef|struct|return)\b|C/C\+\+", raw_text):
                warnings.append("ocr_code_review_recommended")
            if re.search(r"[²³⁴⁵⁶⁷⁸⁹⁰¹^×]|公式|表达式|\d+\s*(?:位|字节|[KMG]?byte|[KMG]?B|ns|MHz|GB/s)\b", raw_text):
                warnings.append("ocr_math_layout_review_recommended")

        has_diagram = has_diagram_hint(raw_text) or filename.lower().endswith((".svg", ".bmp"))
        assets: list[QuestionAsset] = []
        if has_diagram:
            assets.append(
                QuestionAsset(
                    type="image",
                    role="question_attachment",
                    ocrRelated=True,
                    sourceName=filename,
                    description="题面可能包含图形或结构化示意图",
                    metadata={"needsVisionFallback": True},
                )
            )
            warnings.append("diagram_detected")

        if not stem_lines:
            stem_lines = ["题面提取不完整，请人工校准"]
            warnings.append("stem_missing")

        warnings = list(dict.fromkeys(warnings))
        structured_question = StructuredQuestion(
            stem="\n".join(stem_lines).strip(),
            questionType=question_type,
            options=option_items,
            assets=assets,
            suggestedAnswer=None,
            rawText=raw_text,
            hasDiagram=has_diagram,
            warnings=warnings.copy(),
            metadata=QuestionMetadata(
                sourceType=source_type,
                hasDiagram=has_diagram,
                ocrConfidence=confidence,
                importMode="single_question",
                extractionMethod=ocr_result.engine,
            ),
        )

        return StructuredQuestionResult(
            raw_text=raw_text,
            structured_question=structured_question,
            warnings=warnings,
            parser_ms=int((time.perf_counter() - started_at) * 1000),
        )

    @staticmethod
    def _build_option(key: str, content_lines: list[str]) -> OptionItem:
        return OptionItem(key=key, content="\n".join(content_lines).strip())

    @staticmethod
    def _match_option_line(line: str, *, allow_lowercase: bool = False) -> tuple[str, str] | None:
        if re.match(r"^[（(][A-Da-d][）)]", line):
            return None  # (a)/(b)/(c) statements belong to the stem.
        prefix = _WATERMARK_OPTION.match(line)
        if prefix and "√" in prefix.group():
            line = line[prefix.end():]
        match = _OPTION_LINE_PATTERN.match(line)
        if not match:
            return None
        has_noise = bool(match.group("noise"))
        has_sep = bool(match.group("sep"))
        lowercase_content = match.group("content").strip()
        if match.group("key").islower() and not has_noise and not (
            re.match(r"[\u4e00-\u9fff\d]", lowercase_content)
            or (allow_lowercase and re.match(r"[A-Z]", lowercase_content))
        ):
            # A code member such as b.left is not an option label.
            return None
        content = match.group("content").strip()
        if not has_noise and not has_sep:
            return None
        if _NOISE_ONLY_PATTERN.fullmatch(content):
            content = ""
        return match.group("key").upper(), content

    @staticmethod
    def _is_noise_only(line: str) -> bool:
        return bool(_NOISE_ONLY_PATTERN.fullmatch(line.strip()))

    @staticmethod
    def _missing_option_keys(options: list[OptionItem]) -> list[str]:
        present = {item.key for item in options}
        return [key for key in ["A", "B", "C", "D"] if key not in present]

    @staticmethod
    def _average_confidence(ocr_result: OCRBackendResult) -> float | None:
        if not ocr_result.blocks:
            return None
        return round(sum(block.confidence for block in ocr_result.blocks) / len(ocr_result.blocks), 4)
