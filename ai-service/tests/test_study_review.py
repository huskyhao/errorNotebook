import json
import unittest
from dataclasses import replace
from unittest.mock import AsyncMock, patch

from app.agents import study_review
from app.agents.dispatcher import AgentDispatcher
from app.schemas.agent import AgentActionRequest, StudyReviewResult
from app.services.openai_client import OpenAICompatibleError
from tests.test_agent_actions import context


def review_request(**kwargs):
    return AgentActionRequest(traceId="review-1", questionId=1, action="study_review", context=context(**kwargs))


def plan(quote="A"):
    return {
        "reviewFocus": "根据集合列出的元素判断归属。",
        "evidence": [{"source": "attempt", "quote": "B"}, {"source": "reference_answer", "quote": quote}],
        "reviewSteps": ["把选项中的元素和集合枚举逐一对照。"],
        "selfCheckQuestion": "若 S={2,4}，如何判断 3 是否属于 S？",
        "selfCheckCriteria": ["查看 3 是否出现在集合的枚举中。"],
    }


class StudyReviewTest(unittest.IsolatedAsyncioTestCase):
    async def test_preflight_missing_inputs_never_calls_model(self):
        client = AsyncMock()
        missing_stem = review_request()
        missing_stem.context.question.stem = " "
        for request, warning in (
            (missing_stem, "missing_question_stem"),
            (review_request(latestAnswer=" "), "missing_user_answer"),
            (review_request(referenceAnswer=None), "missing_review_basis"),
        ):
            response = await AgentDispatcher(client).run(request)
            self.assertEqual(response.status, "needs_input")
            self.assertEqual(response.warnings, [warning])
            self.assertEqual(response.meta["attempts"], 0)
        client.create_structured_completion.assert_not_awaited()

    async def test_fabricated_quote_is_repaired_once_and_analysis_can_supply_basis(self):
        client = AsyncMock()
        draft = plan()
        draft["evidence"][1] = {"source": "analysis", "quote": "原解析没有这句话"}
        fixed = plan()
        fixed["evidence"][1] = {"source": "analysis", "quote": "3 不在枚举中"}
        client.create_structured_completion.side_effect = [(json.dumps(draft), 0), (json.dumps(fixed), 0)]
        request = review_request(referenceAnswer=None, analysis={"answer": "A", "summary": "3 不在枚举中"})
        with patch.object(study_review, "settings", replace(study_review.settings, ai_max_attempts=3, ai_max_repairs=1)):
            response = await AgentDispatcher(client).run(request)
        self.assertEqual(response.status, "completed")
        self.assertEqual(response.result, StudyReviewResult.model_validate(fixed))
        self.assertEqual(response.meta["attempts"], 2)
        calls = client.create_structured_completion.await_args_list
        self.assertNotIn("categoryCandidates", calls[0].kwargs["user_prompt"])
        self.assertIn("引用未匹配对应来源", json.loads(calls[1].kwargs["user_prompt"])["repairInstruction"])

    async def test_invalid_output_exhausts_budget_without_returning_a_plan(self):
        client = AsyncMock()
        client.create_structured_completion.side_effect = [("invalid JSON", 0), (json.dumps(plan("C")), 0)]
        with patch.object(study_review, "settings", replace(study_review.settings, ai_max_attempts=5, ai_max_repairs=3)):
            response = await AgentDispatcher(client).run(review_request())
        self.assertEqual(response.status, "failed")
        self.assertEqual(response.error.code, "INVALID_OUTPUT")
        self.assertEqual(response.meta["attempts"], 2)
        self.assertIsNone(response.result)

    async def test_provider_error_keeps_safe_code_and_uses_one_attempt(self):
        client = AsyncMock()
        client.create_structured_completion.side_effect = OpenAICompatibleError("PROVIDER_RATE_LIMIT", "rate limited", True)
        response = await AgentDispatcher(client).run(review_request())
        self.assertEqual(response.status, "failed")
        self.assertEqual(response.error.code, "PROVIDER_RATE_LIMIT")
        self.assertTrue(response.error.retryable)
        self.assertEqual(response.meta["attempts"], 1)
