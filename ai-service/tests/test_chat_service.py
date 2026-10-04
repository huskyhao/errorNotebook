import unittest

from app.schemas.chat import ChatMessageItem, ChatRequest
from app.schemas.question import QuestionMetadata, StructuredQuestion
from app.services.chat_service import ChatService
from app.services.openai_client import OpenAICompatibleError


class ChatServiceTest(unittest.IsolatedAsyncioTestCase):
    async def test_chat_uses_injected_provider_reply(self) -> None:
        class FakeClient:
            model = "test-provider"

            async def create_chat_completion(self, *, messages):
                return "选 C，因为它满足题干条件。", 9

        service = ChatService(client=FakeClient())
        request = ChatRequest(
            questionId=72,
            traceId="chat-test",
            question=StructuredQuestion(
                stem="下列说法正确的是？",
                questionType="single_choice",
                suggestedAnswer="C",
                metadata=QuestionMetadata(sourceType="image"),
            ),
            history=[ChatMessageItem(role="user", content="上一轮问题")],
            message="为什么选 C？",
        )

        response = await service.chat(request)

        self.assertEqual(response.status, "completed")
        self.assertEqual(response.reply, "选 C，因为它满足题干条件。")
        self.assertEqual(response.cost["completionTokens"], 9)

    async def test_chat_without_provider_reports_configuration_error(self) -> None:
        service = ChatService(client=None)
        service._client = None
        request = ChatRequest(
            questionId=72,
            traceId="chat-config-test",
            question=StructuredQuestion(stem="题干", questionType="single_choice", metadata=QuestionMetadata(sourceType="image")),
            message="为什么？",
        )

        with self.assertRaises(OpenAICompatibleError) as raised:
            await service.chat(request)

        self.assertEqual(raised.exception.code, "AI_CONFIG_MISSING")


if __name__ == "__main__":
    unittest.main()
