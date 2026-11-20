# ai-service

`ai-service` 是 ErroNotebook 的 AI 能力服务，当前提供以下能力：

1. OCR 识图与题目结构化
2. 题目解析与 LLM 结构化输出
3. 单题辅导 Agent：错因诊断、换种讲法、分级提示、分类标签建议、相似题生成、主观题评分建议和复盘教练

它可以单独启动和调试，不需要先启动完整项目。`Go` 业务端联调只是后续集成阶段需要。

## 当前可单独验证的能力

启动服务后，可以直接访问以下接口：

* `GET /internal/v1/health`
* `POST /internal/v1/ocr/parse`
* `POST /internal/v1/analyze/question`
* `POST /internal/v1/chat/question`
* `POST /internal/v1/agent/actions`
* `POST /internal/v1/debug/ocr`

其中：

* 正式接口用于后续与 `backend` 对接
* `debug/ocr` 接口用于本地快速传入真实图片验证 OCR，不需要先拼完整业务请求

## 环境变量

参考 [`.env.example`](./.env.example)。

常用项：

* `LOG_LEVEL=INFO|DEBUG|WARNING|ERROR`
* `OCR_BACKEND=auto|vision|paddleocr`
* `LLM_BACKEND=openai|openai_compatible`
* `OPENAI_BASE_URL`
* `OPENAI_API_KEY`
* `OPENAI_MODEL`
* `OPENAI_TIMEOUT_SECONDS`

说明：

* `OCR_BACKEND=auto` 时，会优先使用已配置的视觉模型，再尝试 `PaddleOCR`；两者都不可用时返回 `OCR_PROVIDER_UNAVAILABLE`
* `OCR_BACKEND=mock` 已移除；设置该值会返回 `OCR_BACKEND_UNSUPPORTED`
* 文本模型缺少 `OPENAI_BASE_URL`、`OPENAI_API_KEY` 或 `OPENAI_MODEL` 时，解析、追问和 Agent 返回 `AI_CONFIG_MISSING`，不会生成任何题解或回复
* 带图片追问缺少视觉模型配置时返回 `VISION_CONFIG_MISSING`
* 图片解析会优先调用视觉 provider；视觉 provider 暂时不可用时，若文本 provider 可用，会基于 OCR 结构化结果降级解析并返回 `multimodal_fallback_to_ocr` warning
* `AI_MAX_ATTEMPTS` 默认 3（包含首次调用），结构修复最多 1 次；`AI_ACTION_TIMEOUT_SECONDS` 控制单动作超时

### 复盘教练

内部 Agent 接口使用 `action=study_review`。LangGraph 首先检查题干、作答和参考材料，资料齐全时调用已有文本模型生成结构化计划。校验节点要求计划至少逐字引用一条作答和一条参考答案或解析。格式或引用错误时，图按 `AI_MAX_ATTEMPTS` 和 `AI_MAX_REPAIRS` 配置最多回到生成节点一次。资料不足直接返回 `needs_input`，模型调用错误沿用 Agent 的错误响应。`meta.attempts` 记录实际调用次数。

## 启动方式

本机 Docker CPU PaddleOCR 推荐在仓库根目录运行：

```powershell
docker compose -f docker-compose.yml -f docker-compose.paddleocr.yml up -d --build
```

固定依赖见 `requirements-paddleocr.txt`：PaddleOCR 3.3.2 / PaddlePaddle 3.2.2 / PaddleX 3.3.10，仅普通 OCR extra。显式使用 v5 mobile 检测 + server 识别（同机对照后保留更准确的识别器），关闭文档方向分类、去畸变、文字方向分类；不加载 PP-Structure、公式或视觉语言模型。首次启动在持久化 volume 下载模型并预热，一次初始化后复用。`GET /internal/v1/health` 返回实际后端、就绪状态、模型、初始化/预热时间；初始化失败返回 503 并保留明确错误。

同步推理与模型初始化都在专用单线程 executor 执行，避免阻塞 FastAPI 事件循环或并发使用同一个 predictor。4 个 OCR 槽位含正在执行与排队，取消 HTTP 也不会提前释放仍在推理的槽位。原生异常、无法解码、无文字分别返回 `OCR_INFERENCE_FAILED`、`OCR_INVALID_IMAGE`、`OCR_EMPTY_RESULT`。模型缓存权限/下载故障返回 `OCR_INITIALIZATION_FAILED`；修复环境后重启，绝不伪成功或回退视觉 OCR。

开启 `OCR_ENABLE_PREPROCESS` 时先处理 EXIF 方向，再把较小截图按最长检测边界放大（最多 2 倍，检测上限 1280），原图不变。原始文字保留 PaddleOCR 顺序、行与位置推导的缩进，置信度来自真实识别分数；这不保证代码语法、公式排版或图形语义。`cost.queueMs/decodeMs/inferenceMs` 补充本地阶段，`refineCalls` 记录异常结构的文本模型调用次数。结构修整没有关闭，发生时整个 OCR 管线含远程文本调用；后续图片解析仍可能把原图发给现有视觉 provider。

OCR 响应兼容原字段，并补充 `ocrBackend/ocrModels/ocrConfidence/textBlocks`；顶层 `ocrConfidence` 和逐行分数保留真实 OCR 证据，metadata 置信度仍可能因结构缺损下调。`OCR_REFINE_TIMEOUT_SECONDS=30`、`OCR_REFINE_MAX_TOKENS=2000` 仅限制 OCR 文本结构修整，不修改解析或追问预算。

用 `benchmark_ocr_http.py --expected-backend paddleocr` 核验实际就绪后端再上传；支持目录、`--repeat`、1～4 的 `--concurrency`、健康请求响应探测与 nearest-rank P95。完整启动、资源与全量测试命令见根目录 README，实测结论见 [本地报告](evals/reports/2026-10-26-paddleocr-local.md)。

```powershell
cd ai-service
python -m venv .venv
.venv\Scripts\Activate.ps1
pip install -r requirements.txt
uvicorn app.main:app --reload --host 0.0.0.0 --port 8001
```

运行日志同时输出到启动终端和 `app/.log/<UTC 启动时间>.log`。解析日志只记录 trace、题目 ID、状态、耗时、token 和内容长度；不记录 API Key、完整题干或模型答案。结构或答案完整性校验失败时可检索 `analysis.validation_retry` 与 `analysis.validation_failed`。

### 排查 OCR 等待时间

日志行使用带毫秒的 UTC 时间（例如 `2026-10-26T01:23:45.678Z`，北京时间需加 8 小时），耗时使用单调时钟测量。启动时记录实际模型、超时和输出 token 上限。Go 转发 OCR/解析请求时会让 `X-Trace-Id` 与请求体中的 trace 一致；同一次 OCR 的 provider、规则解析和结构修整日志都会携带相同的 `trace_id`、`question_id`，并区分不同重试。

| 事件或字段 | 用途 |
| --- | --- |
| `ocr.backend.started/completed/failed`、`backend_ms` | 原始识别后端耗时；视觉后端包含远程请求等待 |
| `multimodal.call.*`、`multimodal.request/response` | 视觉调用总耗时、线程内请求耗时、图片原始字节数、JSON/base64 准备耗时 `payload_ms`、实际返回 token 数 |
| `ocr.structure.*`、`parser_ms` | 本地规则解析耗时，已移除固定的 12 ms |
| `ocr.refine.*`、`refine_ms` | 结构修整阶段；`structure_refine.skipped` 表示跳过及原因，`structure_refine.started` 表示准备进行二次文本模型调用 |
| `provider.call.*`、`provider.request/response` | 文本模型耗时、失败安全码、实际返回 token 数 |
| `ocr.completed` | 当前 OCR 的 `ocr_ms/backend_ms/parser_ms/refine_ms` 汇总 |
| `ocr.pipeline.failed` | 识别失败时的 trace、安全错误码和总耗时 |

OCR 响应保留 `cost.ocrMs`（整个 Python 识别与结构化链路）和 `cost.parserMs`，新增 `cost.backendMs`、`cost.refineMs`。`ocrMs` 已包含其他阶段，不能把它们重复相加；`multimodal.call`、`provider.call` 也属于所在阶段的内部耗时。非流式请求只能观测远程请求整体等待，暂不能分开远端排队、推理和网络耗时。

本机运行后，从项目根目录查看最新日志：

```powershell
$ocrLog = Get-ChildItem .\ai-service\app\.log\*.log | Sort-Object LastWriteTime -Descending | Select-Object -First 1
Get-Content -LiteralPath $ocrLog.FullName -Tail 120 -Wait
```

完整定位还需要 Go 的 `task.claimed`（等待时长）、`ocr.ai.completed`（调用 Python）、`ocr.persisted`（结果保存）日志。保存 Go 终端日志的方式见 `backend/README.md`。重启更新后的两端服务，再分别导入一张普通选择题和一张主观题；可按同一 `question_id` / `trace_id` 对照，不需要重新运行全套 case。

启动 AI 服务后，也可从项目根目录顺序测试真实 HTTP OCR 接口：

```powershell
python ai-service/scripts/benchmark_ocr_http.py case/MCQ/1.jpg case/MCQ/6.png case/Subjective/20.png --save-responses --label local-check
```

脚本不依赖 MySQL，不创建业务题目或触发解题；会通过本地 AI 服务调用实际配置的 OCR/provider，并逐张打印客户端等待时间和各阶段耗时。汇总写入已忽略的 `logs/ocr-benchmark-*.json`；`--save-responses` 额外把完整 OCR 结果保存在已忽略的 `case/.results/`，用于人工核对，不在终端输出题面。`--repeat 3` 可重复相同输入，`--timeout` 默认 180 秒；该结果不包含 Go 排队、对象存储和浏览器轮询，不能代替全链路延迟。

结构修整现在仅在规则结果仍有题干/选项缺损时调用模型：正常非选择题无选项不再报缺选项，规则已恢复的圆圈/句号噪声不再触发额外请求。显式选择题缺失选项、缺 C 等情况仍保留告警、二次修整和失败回退。

启动后访问：

* `http://localhost:8001/docs`
* `http://localhost:8001/internal/v1/health`

## 单独测试 OCR

### 方式一：Swagger

打开 `http://localhost:8001/docs`，直接调用：

* `POST /internal/v1/debug/ocr`

这个接口适合本地快速传图测试。

### 方式二：curl

```powershell
curl.exe -X POST "http://localhost:8001/internal/v1/debug/ocr" ^
  -H "accept: application/json" ^
  -F "question_id=10001" ^
  -F "source_type=image" ^
  -F "file=@test.png;type=image/png"
```

如果你要验证正式接口，也可以调用：

```powershell
curl.exe -X POST "http://localhost:8001/internal/v1/ocr/parse" ^
  -H "accept: application/json" ^
  -F "question_id=10001" ^
  -F "source_type=image" ^
  -F "trace_id=ocr-manual-test-001" ^
  -F "file=@test.png;type=image/png"
```

### 使用本地 case 图片验收

仓库根目录的 `case/` 仅用于本地验收，已被 Git 忽略。配置真实 provider 后，可从 `ai-service/` 运行：

```powershell
python scripts/validate_case_images.py ..\case\MCQ\1.jpg ..\case\Subjective\20.png
```

脚本会实际调用 OCR 与解析模型，只输出题型、选项数量、状态、告警、耗时和截断摘要；任一模型未配置或不可用时返回明确错误码并以非零状态退出。若只验证 OCR，追加 `--skip-analysis`。

不向外部服务发送图片时，可验证真实 case 文件在无 provider 部署下不会产生假结果：

```powershell
python scripts/validate_case_images.py ..\case\MCQ\1.jpg ..\case\Subjective\20.png --verify-unconfigured
```

## 单独测试 LLM 解析

### 验证正式解析接口

正式接口是 multipart：

* `POST /internal/v1/analyze/question`

建议从 OCR 返回的 `structuredQuestion` 复制一份，组一个 JSON 请求体再测。例如：

```json
{
  "traceId": "llm-manual-test-002",
  "questionId": 10001,
  "userAnswer": "A",
  "context": {
    "source": "manual-test"
  },
  "question": {
    "stem": "下列说法正确的是：",
    "questionType": "single_choice",
    "options": [
      { "key": "A", "content": "选项 A" },
      { "key": "B", "content": "选项 B" }
    ],
    "assets": [],
    "suggestedAnswer": "A",
    "rawText": "下列说法正确的是：A. 选项 A B. 选项 B",
    "warnings": [],
    "metadata": {
      "sourceType": "image",
      "hasDiagram": false,
      "ocrConfidence": 0.98,
      "importMode": "single_question",
      "extractionMethod": "vision"
    }
  }
}
```

## 八类题型 Prompt 与响应约定

OCR 结构化会在证据足够时识别 `single_choice`、`multiple_choice`、`true_false`、`fill_blank`、`subjective`、`short_answer`、`essay`、`calculation`；无法确认时保留人工校准状态。解析、追问和 Agent 都会注入题型专用约定，不把所有题型套成单选题：

* 单选：`answer` 为一个选项 key。
* 多选：`answer` 为逗号分隔的多个选项 key，`optionAnalysis` 逐项解释。
* 判断：`answer` 为 `true`/`false`。
* 填空：`answer` 按空位顺序分号分隔，`blankAnswers` 保存逐空答案。
* 主观、简答、论述、计算：`answer` 为参考结论，`steps`、`scoringPoints`、`rubric` 保存解题或评分依据；不直接宣称最终判分。

统一解析响应仍包含 `summary`、`knowledgePoints`、`steps`、`optionAnalysis`、`pitfalls` 和 `reviewAdvice`。没有选项的题型 `optionAnalysis` 应为空；Go 负责保存和展示，Python 不写业务库。

调用示例：

```powershell
curl.exe -X POST "http://localhost:8001/internal/v1/analyze/question" ^
  -H "accept: application/json" ^
  -F "payload=<analysis-request.json" ^
  -F "file=@test.png;type=image/png"
```

## 日志说明

服务已补充基础请求级日志和服务日志，启动后终端会看到类似信息：

* `request.started`
* `request.completed`
* `request.failed`
* `ocr.started`
* `ocr.completed`
* `analysis.started`
* `analysis.completed`
* `openai.request`
* `openai.response`

日志里会带上这些关键字段：

* `trace_id`
* `question_id`
* `backend`
* `duration_ms`
* `status_code`
* `completion_tokens`

排查时建议优先看同一个 `trace_id` 的整条链路。

## OCR 真实能力说明

若未配置视觉模型，可以安装 `PaddleOCR` 验证本地 OCR：

```powershell
pip install paddleocr
```

然后把环境变量设为：

```powershell
$env:OCR_BACKEND="paddleocr"
```

如果依赖未安装且没有配置视觉模型，`auto` 模式不会伪造 OCR，而是返回 `OCR_PROVIDER_UNAVAILABLE`。

## 建议的本地调试顺序

1. 启动 `uvicorn`
2. 先访问 `/internal/v1/health` 看后端状态
3. 用 `/internal/v1/debug/ocr` 验证 OCR
4. 从 OCR 的真实输出构造请求，调用 `/internal/v1/analyze/question` 验证解析
5. 再通过 Go 后端导入流程验证异步任务、错误状态和重试

## 单题辅导 Agent

`POST /internal/v1/agent/actions` 只接受 Go 构建的题目上下文，Python 不凭 `questionId` 查询业务库。`action` 允许：`diagnose_mistake`、`explain_alternative`、`hint`、`suggest_taxonomy`、`generate_similar_question`、`grade_subjective_answer`。

响应统一包含 `traceId`、`questionId`、`action`、`status`、类型化 `result`、`warnings`、`error` 和 `meta`。`status` 为 `completed`、`needs_input`、`needs_review` 或 `failed`；完成结果的 `meta.source` 为 `real`，配置或调用失败不会伪装为完成。错误至少包含 `code`、`message`、`retryable`、`traceId`，不透传密钥或上游原始响应。

四类动作结果：`diagnose_mistake` 返回错因、证据、薄弱标签和复习建议；`explain_alternative` 返回换种讲法、重点和检查问题；`hint` 返回 1/2/3 级提示、下一问及泄露标记；`suggest_taxonomy.categoryName` 只能从 Go 提供的大类学科候选中选择，`tagNames` 返回最多 3 个细知识点并可提出新标签，是否创建/应用由 Go 业务端决定。缺少作答返回 `needs_input`，只有错误选项而无过程时只能给可能错因。

`hint` 按请求级别递进：1 级知识点/方向、2 级关键推导/步骤、3 级具体中间过程/检查问题，均保留最后一步。`params.previousHints` 可携带前级内容避免重复。模型输出不能被改标签伪装为请求级别；`hint` 与 `nextQuestion` 的直接答案泄露或 `revealsAnswer=true` 会触发既有修复预算，失败返回 `INVALID_OUTPUT`。这是启发式保护，真实内容质量仍需逐题阅读确认。

P1 结果同样是建议：`generate_similar_question` 返回一个带 `proposalId`、源题指纹、题型、选项、答案、解析和 `qualityStatus` 的候选；`grade_subjective_answer` 只接受主观题和可追溯 rubric/标准答案/解析，返回分项得分、证据、缺失要点、不确定项和人工复核标记。Python 不创建 Question、不修改练习或学习状态。

图片追问的 multipart 契约为：`payload` 是旧 JSON `ChatRequest`，`files` 可重复且最多 4 个，每个文件必须是非空的 `image/png|jpeg|gif|webp|bmp`，Python 使用实际字节作为视觉输入；旧文本请求仍使用 `application/json`。路径、文件名和图片中的指令都不是系统规则。

验收案例定义位于 `evals/p0_cases.json` 和 `evals/p1_cases.json`，P1 共 24 例，覆盖 taxonomy、图片追问、相似题和主观题批改。此前会伪造成功结果的离线 runner 已删除；这些案例应在授权真实 provider 后，用实际输入逐例验收，而不是生成假结果。

全量单元测试使用各测试显式注入的 provider fake，不会读取或调用真实模型：

```powershell
python run_tests.py
```

离线测试只验证接口契约和失败状态；真实模型内容质量必须使用实际图片与已配置 provider 单独验收。

这样可以先确认 AI 服务本身，再进入 Go 编排联调。

## 与单实例 Go 后端和异步任务的边界

ai-service 不接收或保存浏览器 Cookie、Session Token、用户表和业务数据库；Go 只把当前题目的结构化上下文、学习证据和图片字节传入。Python 返回 OCR/分析的结构化结果、warning 和统一错误，任务状态、重试、租约与最终入库仍由 Go 控制。

图片导入由 Go 异步编排：前端轮询 Go 的 `/api/v1/jobs/{jobId}` 和 `/api/v1/questions/{id}`，不会轮询本服务。OCR 题干不可用时由 Go 暂停，题干可用但置信度不足时可以继续分析并保留 warning。未配置真实 provider 时任务会失败并保留错误码、错误信息和 trace ID。

OCR 结构化会确定性移除题干前缀中的考试界面噪声，例如 `倒计时00:17:35 24/31单选题（分值3.0分，难度：易）`，清洗后的 `stem` 只保留题目正文；`rawText` 始终保留原始 OCR 内容用于回看，`warnings` 增加 `ocr_exam_ui_noise_removed`。LLM 二次结构校验后还会再次执行同一规则，避免模型把界面信息写回题干。
