# Backend API

本文档对齐当前 `backend/` 真实实现，作为第一阶段 MVP 联调入口。

统一前缀：`/api/v1`

统一响应：

```json
{
  "data": {}
}
```

统一错误：

```json
{
  "error": {
    "code": "ERROR_CODE",
    "message": "error message"
  }
}
```

## 0. 单实例数据模型

Go 不创建或校验用户、账号、登录态、Cookie 或浏览器 session。前端请求无需携带 `credentials`，也不需要提交 `userId`。题目、解析、任务、聊天、附件、proposal、练习、学习状态、分类和标签都直接属于当前部署实例；对象 key 使用 `questions/{questionId}/...`。

数据库启动时会确保 `数据结构`、`计算机组成原理`、`操作系统`、`计算机网络` 四个顶层分类存在。分类和标签是当前实例的普通词表，AI 只能从现有分类中选择，并由 Go 校验后应用。

## 1. 服务边界

### Go `backend`

负责：

* 对前端提供统一 REST API。
* 题目录入、批量导入、题目详情、作答、解析状态、聊天记录、收藏、分类、标签、做题会话等业务能力。
* 持久化 `Question / Job / Analysis / ChatMessage / Category / Tag / BatchImport / PracticeSession` 等业务数据。
* 调用 Python `ai-service`，并维护 OCR、解析、追问相关状态。

不负责：

* OCR 算法本身。
* LLM 解析和追问生成本身。
* 让前端直接访问 Python 服务。

### Python `ai-service`

当前被 Go 调用的内部接口：

* `POST /internal/v1/ocr/parse`
* `POST /internal/v1/analyze/question`
* `POST /internal/v1/chat/question`

Python 服务只返回结构化 JSON，不直接写业务库。

### 1.1 AI Provider 状态

`GET /api/v1/settings/ai` 由 Go 读取 Python `/internal/v1/health` 的脱敏配置状态：

```json
{
  "data": {
    "text": { "provider": "openai_compatible", "model": "模型名", "configured": true },
    "vision": { "provider": "not_configured", "model": null, "configured": false },
    "source": "server_env"
  }
}
```

API Key 只允许通过 AI 服务端 `.env` 或 secrets 注入，永不返回原文、URL 或日志。设置页是只读状态页，不提供浏览器填写、`localStorage` 保存或前端直连 Python。

## 2. 题目接口

### 2.1 单题导入

`POST /api/v1/questions/import`

支持：

* `multipart/form-data` 上传图片文件。
* `rawText + sourceType=manual` 手动文本导入。

请求字段：

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `file` | file | 图片导入必填 | 图片文件 |
| `rawText` | string | 手动导入必填 | 原始题目文本 |
| `sourceType` | string | 否 | `image` / `manual`，默认 `image` |

响应（上传接口立即返回占位题目，任务在后台执行）：

```json
{
  "data": {
    "jobId": "ocr_1748260000000000000",
    "questionId": 1,
    "status": "queued"
  }
}
```

说明：

* 图片导入时，Go 先把原图写入对象存储，再创建 `question + job`，不在上传请求中调用 OCR。
* OCR 成功后回填题干、题型、选项、建议答案、原始 OCR 文本、图片路径等字段。
* 结构化阶段会剥离题干开头的倒计时、题目进度、题型、分值、难度和“第 N 题”等考试界面信息，并保留原始 OCR 证据；发生清洗时写入 `ocr_exam_ui_noise_removed` warning。
* 手动导入会直接创建题目并将 OCR 状态置为 `completed`。
* 图片 OCR 成功后会自动创建解析任务，OCR 和解析均由数据库 worker 在后台调用 Python 服务；手动创建题目如需解析，由前端调用 `POST /api/v1/questions/{id}/analyze`。

Go 调 Python 时保证 `question.warnings` 即使为空也序列化为 `[]`，不得发送 `null`；否则 Python 的结构化契约会拒绝该分析请求。

### 2.2 批量导入

`POST /api/v1/questions/batch-import`

请求格式：`multipart/form-data`

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `files` | file[] | 是 | 多个图片文件 |
| `sourceType` | string | 否 | 默认 `image` |

响应：

```json
{
  "data": {
    "batchId": 1,
    "total": 2,
    "questions": [
      {
        "fileIndex": 0,
        "fileName": "q1.png",
        "questionId": 10,
        "status": "queued"
      }
    ]
  }
}
```

说明：

* Go 会先创建批次、题目占位记录和批次明细。
* 每个文件先保存为独立对象并创建 OCR Job，由 `TASK_WORKER_COUNT` 个数据库 worker 按队列处理。
* 单个文件 OCR 完成后会自动触发解析。
* 单文件校验或存储失败会在批次明细中返回 `status=failed`、`processingStage=upload` 和 `error`。同批有效文件继续处理。可通过每个成功接收的 `questionId` 查询题面。

### 2.3 查询批量导入状态

`GET /api/v1/batch-imports/{id}`

响应：

```json
{
  "data": {
    "batchId": 1,
    "total": 2,
    "questions": [
      {
        "fileIndex": 0,
        "fileName": "q1.png",
        "questionId": 10,
        "status": "completed",
        "error": ""
      }
    ]
  }
}
```

批量明细状态：`queued` / `processing` / `completed` / `failed` / `needs_review`。`processingStage` 会区分 `ocr`、`analysis_queued`、`analysis` 和终态。

### 2.4 题目列表

`GET /api/v1/questions`

支持筛选：

| 参数 | 说明 |
| --- | --- |
| `categoryId` | 分类 ID；传 `0` 表示未分类 |
| `isFavorited` | `true` / `false` |
| `tagIds` | 逗号分隔的标签 ID，如 `1,2` |
| `questionType` | 八类题型之一：`single_choice` / `multiple_choice` / `true_false` / `fill_blank` / `subjective` / `short_answer` / `essay` / `calculation` |
| `ocrStatus` | OCR 状态 |
| `analysisStatus` | 解析状态 |
| `keyword` | 按题干模糊搜索 |

响应：`QuestionDetail[]`。

列表和详情的 `practiceAvailability` 由 Go 根据 OCR 状态、题干、选项及结构化告警计算。上传请求返回后即可继续导入。

| 值 | 页面操作 |
| --- | --- |
| `recognizing` | 显示识别进度 |
| `ready` | 可以加入练习，解析可继续在后台运行 |
| `calibrate` | 打开原图对照校准，修复缺失的选项或题干 |
| `failed` | 有已保存原图的 OCR 任务可重试识别 |

### 2.5 题目详情

`GET /api/v1/questions/{id}`

响应字段包括：

* `id`
* `stem`
* `questionType`
* `correctAnswer`
* `referenceAnswer`、`referenceAnswerSource`。详情在有可用依据时返回参考值和来源（`manual` 或 `analysis`）。`correctAnswer` 仍可包含供校准的识别候选。
* `userAnswer`
* `ocrStatus`
* `analysisStatus`
* `sourceType`
* `rawOcrText`
* `categoryId`
* `categoryName`
* `diagramDescription`
* `hasDiagram`
* `imagePath`
* `isFavorited`
* `options`
* `assets`
* `tags`

### 2.6 更新题目

`PATCH /api/v1/questions/{id}`

OCR 失败后可用此接口提交非空人工题干。保存后 `parseSource=manual_corrected`，题目 `ocrStatus=completed` 表示题干已可用；原 OCR Job 的 failed 和错误保留，不生成虚假 OCR 原文。此前没有进入分析任务的题目改为 `analysisStatus=pending`，前端显示“已人工校准 / 待解析”，通过显式解析动作继续，不自动外发原图。

请求：

```json
{
  "stem": "题干",
  "questionType": "single_choice",
  "correctAnswer": "B",
  "categoryId": 1,
  "options": [
    { "key": "A", "content": "选项 A" },
    { "key": "B", "content": "选项 B" }
  ]
}
```

说明：

* 所有字段均可按需传入。
* `options` 传入时会整体替换该题选项。
* 返回更新后的题目详情。

### 2.7 删除题目

`DELETE /api/v1/questions/{id}`

行为：

* 删除题目。
* 删除关联选项、素材、解析记录、聊天记录、任务记录、题目标签关联。
* 尝试删除题目原图对应的对象存储对象。

成功响应：`204 No Content`

## 3. 作答与解析

### 3.1 提交作答

`POST /api/v1/questions/{id}/answer`

请求：

```json
{
  "userAnswer": "B"
}
```

响应：更新后的题目详情。

分类字段约束：`categoryId` 是题目的唯一学科分类，传正整数只能指向当前用户可见的系统/自有顶层分类，传 `null` 表示未分类；Go 会拒绝不存在、他人私有或带父级的分类。

### 3.2 生成解析

`POST /api/v1/questions/{id}/analyze`

行为：

* Go 创建 `analyze` job。
* Go 将题目、选项、用户答案等上下文组装为结构化请求。
* Go worker 在领取 analyze Job 后调用 `ai-service` 的 `/internal/v1/analyze/question`，支持自动重试和租约恢复。
* 成功后写入 `analyses`，并将 `questions.analysis_status` 更新为 `completed`。
* 失败后将 `questions.analysis_status` 更新为 `failed`，并记录 job 错误。

响应：

```json
{
  "data": {
    "jobId": "analyze_1748260000000000000",
    "questionId": 1,
    "status": "processing"
  }
}
```

### 3.3 获取解析

`GET /api/v1/questions/{id}/analysis`

返回该题最新一条解析记录。

响应：

```json
{
  "data": {
    "id": 1,
    "questionId": 1,
    "provider": "ai-service",
    "answer": "B",
    "content": {
      "summary": "解析摘要",
      "steps": []
    },
    "createdAt": "2026-08-11T00:00:00Z"
  }
}
```

## 4. 题目追问

### 4.1 发送追问

`POST /api/v1/questions/{id}/chat`

请求：

```json
{
  "message": "为什么 B 不对？"
}
```

当前真实链路：

* Go 保存用户消息。
* Go 读取题目、选项、用户答案、最新解析和历史聊天记录。
* Go 调用 Python `ai-service` 的 `/internal/v1/chat/question`。
* Go 保存 assistant 回复。
* 如果 Python 服务暂时不可用，Go 会保存一条本地降级回复，前端接口不变。
* 前端仍只调用 Go 的 `/api/v1/questions/{id}/chat`。

响应：该题完整聊天记录，按 `id asc` 排序。

### 4.2 获取聊天记录

`GET /api/v1/questions/{id}/chat`

响应：该题聊天记录数组。

## 5. 收藏与标签

### 5.1 收藏题目

`POST /api/v1/questions/{id}/favorite`

请求：

```json
{
  "isFavorited": true
}
```

响应：更新后的题目详情。

### 5.2 设置题目标签

`POST /api/v1/questions/{id}/tags`

请求：

```json
{
  "tagIds": [1, 2]
}
```

说明：

* 传入的 `tagIds` 会整体替换该题当前标签关联。
* 传空数组表示清空标签。
* Go 会去重并校验所有 tag ID；不存在的标签返回 `400 INVALID_TAG_IDS`。

响应：更新后的题目详情。

### 5.3 标签列表

`GET /api/v1/tags`

响应：标签数组。

### 5.4 创建标签

`POST /api/v1/tags`

请求：

```json
{
  "name": "函数"
}
```

响应：创建后的标签。

### 5.5 删除标签

`DELETE /api/v1/tags/{id}`

行为：

* 删除标签。
* 删除该标签与题目的关联。

成功响应：`204 No Content`

## 6. 分类

### 6.1 分类列表

`GET /api/v1/categories`

响应：分类数组，按 `id desc` 排序。

### 6.2 分类树

`GET /api/v1/categories/tree`

响应：

```json
{
  "data": {
    "categories": [
      {
        "id": 1,
        "name": "数学",
        "parentId": null,
        "questionCount": 12
      }
    ],
    "uncategorized": 3
  }
}
```

说明：

* 当前返回的是带 `parentId` 和 `questionCount` 的扁平节点数组，由前端组织展示。
* `uncategorized` 表示未分类题目数量。

### 6.3 创建分类

`POST /api/v1/categories`

请求：

```json
{
  "name": "计算机网络"
}
```

分类是每题唯一、稳定的顶层学科维度；当前不创建子分类。`parentId` 仅为旧数据兼容保留，创建/更新时传入非空值会返回 `400 INVALID_CATEGORY`。TCP、UDP 等细粒度知识点应通过标签接口管理。

响应：创建后的分类。

### 6.4 更新分类

`PUT /api/v1/categories/{id}`

请求：

```json
{
  "name": "计算机网络"
}
```

响应：更新后的分类。

### 6.5 删除分类

`DELETE /api/v1/categories/{id}`

行为：

* 删除分类。
* 子分类会提升到被删除分类的父级。
* 属于该分类的题目会被置为未分类。

成功响应：`204 No Content`

### 6.6 AI 自动分类与标签

AI 解析结果可以包含可选的 `content.taxonomySuggestion`：

```json
{
  "categoryName": "计算机网络",
  "tagNames": ["TCP", "拥塞控制"],
  "confidence": 0.86
}
```

Python 只负责生成该字段，不直接写入业务库。`categoryName` 只能命中 Go 给出的顶层学科候选；`tagNames` 最多 3 个，优先复用已有标签，也可提出新的细粒度知识点。Go 校验后把新标签写入当前实例词表，再保存解析记录，并在分析完成时自动应用到尚未人工设置 taxonomy 的题目。没有匹配的大类学科时保持未分类，用户可在题目详情手动修改。

## 7. 做题会话

### 7.1 创建做题会话

`POST /api/v1/practice-sessions`

请求：

```json
{
  "name": "今日混合练习",
  "questionIds": [1, 2, 3]
}
```

说明：

* `questionIds` 必填且不能为空。
* 支持八类题型：`single_choice`、`multiple_choice`、`true_false`、`fill_blank`、`subjective`、`short_answer`、`essay`、`calculation`。
* 单选、多选、判断和填空题可基础自动判分；主观、简答、论述和计算题提交后进入 `manual_required`。
* 若不传 `name`，后端会生成默认名称。

响应：做题会话详情。

### 7.2 做题会话列表

`GET /api/v1/practice-sessions`

省略 `status` 返回全部会话。`?status=in_progress` 返回可续做的练习，`?status=submitted` 返回已交卷的练习。结果按创建时间降序排列，同一创建时间按会话 ID 降序排列。没有匹配项时返回空数组，传入不支持的状态值返回 HTTP 400 和 `INVALID_STATUS`。

每个会话返回题量 `totalCount`、已保存非空答案的题数 `answeredCount`、已判对错的题数 `gradedCount` 和答对数 `correctCount`。未作答和已跳过的题均不计入 `answeredCount`。统计正确率使用已交卷会话的答对总数除以已判题总数。分母为零时页面显示「—」。

未交卷时，`totalCount` 按剩余题目计算。练习中的题全部删除后，该会话从续做列表消失；通过原链接打开详情会得到空数组 `questions: []`。作答和跳过接口仍使用详情中的原始 `orderIndex`。

### 7.3 做题会话详情

`GET /api/v1/practice-sessions/{id}`

响应字段包括：

* `id`
* `name`
* `status`
* `totalCount`
* `correctCount`
* `createdAt`
* `questions`

会话状态：`in_progress` / `submitted`。

题目状态：`unanswered` / `answered` / `skipped`。

### 7.4 作答会话内题目

`POST /api/v1/practice-sessions/{id}/answer`

请求：

```json
{
  "orderIndex": 0,
  "userAnswer": "A"
}
```

响应：

```json
{
  "data": {
    "status": "answered"
  }
}
```

### 7.5 跳过会话内题目

`POST /api/v1/practice-sessions/{id}/skip`

请求：

```json
{
  "orderIndex": 0
}
```

响应：

```json
{
  "data": {
    "status": "skipped"
  }
}
```

### 7.6 提交做题会话

`POST /api/v1/practice-sessions/{id}/submit`

行为：

* Go 对照出题时保存的题面。显式 `PATCH /questions/{id}` 提交的非空 `correctAnswer` 绑定到该版本，优先用于判分。仅编辑题面后，原有答案需要重新确认。可用 AI 依据来自已完成、指纹匹配的最新解析。冲突的 AI 答案不能覆盖有效的人工确认。
* 题面变化、缺少有效客观题答案或答案标号无法映射到选项时，保存作答并返回 `status=gradingStatus=needs_review`。该题的 `isCorrect`、`score`、`maxScore` 和参考答案省略。记录练习时间，保留错题次数、连对、掌握度和复习日期。
* 有有效依据的客观题跳过仍按零分计。主观题作答沿用 `manual_required`。
* 会话、明细及学习状态在一个事务内提交。对同一会话再次交卷返回已保存结果，写入失败可原请求重试。
* 交卷以尚存的题目为准。题目全部删除后提交返回 HTTP 400 和 `SUBMIT_FAILED`。

响应：做题结果。

### 7.7 获取做题结果

`GET /api/v1/practice-sessions/{id}/results`

说明：

* 仅已提交会话可获取结果。
* 未提交会话会返回错误。

响应字段包括：

* `id`
* `name`
* `status`
* `totalCount`
* `correctCount`
* `scorePercent`
* `gradedCount`
* `createdAt`
* `questions`

每个结果明细的 `id` 标识这一次作答，`question.id` 标识题目。新记录展示当时的题面及判分参考答案。在已交卷结果中，`previousAnswer` 提供上次作答，`mistakeReason` 提供本题已有错因，`reviewWarning` 提示历史依据需核对。进行中的会话只返回本轮作答和题面。`scorePercent` 保留已有按分值计算的百分制契约。

旧题优先使用能核实的来源。原有手工题或人工接纳的相似题，在没有解析记录、没有过期标记且答案有效时，沿用题目答案。缺少图示版本信息的历史解析需重新核对。来源不明的图片识别候选可通过校准确认。已交卷会话保留交卷时的题量、答对数和已判题数。尚无已判题数快照的旧记录按现存判定明细重算答对数和已判题数。所有明细已删除时结果返回 `questions: []`。缺少题面快照的历史记录只显示已有成绩和作答，并提示核对。

### 7.8 今日复习

`GET /api/v1/recommendations/practice` 的五组推荐都只选当前可作答的题目。`today_review` 组的 `totalCount` 表示满足 `next_review_at <= 当前时间` 的全部题数，包含仍需识别或校准的题目。`count` 和 `questionIds` 表示本轮可开始的练习，按到期时间、题目 ID 排序，最多 8 道。若全部到期题均暂不可练，`totalCount` 保留总数，`count` 为 0，`questionIds` 为空数组。统计页按该组的 ID 创建练习。

## 8. 任务状态

`GET /api/v1/jobs/{jobId}`

返回字段：

* `id`
* `jobId`
* `questionId`
* `jobType`
* `status`
* `errorCode`
* `errorMessage`
* `attempts`
* `maxAttempts`
* `processingStage`
* `nextRunAt`
* `lockedAt`
* `startedAt`
* `finishedAt`
* `createdAt`
* `updatedAt`

任务状态：`queued` / `processing` / `completed` / `needs_review` / `failed`（旧数据库中的 `pending` 仍可被 worker 兼容接管）。题目自身分别返回 `ocrStatus` 与 `analysisStatus`，分析尚未生成时是 `queued`/`processing`，不是“无解析”。

图片分析优先把 Go 已校验的原图通过 multipart 交给 Python 视觉 provider；视觉 provider 超时或暂时不可达时，Python 若仍有可用文本 provider，会基于 OCR 结构化结果继续解析，并在 AI 响应 warning 中返回 `multimodal_fallback_to_ocr`。文本 provider 也不可用时返回明确的 `PROVIDER_TIMEOUT`/`PROVIDER_UNAVAILABLE`，Go 按 Job 重试策略处理，不回退到 mock 成功结果。

重试失败任务：

* `POST /api/v1/jobs/{jobId}/retry`：重置失败 Job 并重新入队。
* `POST /api/v1/questions/{id}/ocr/retry`：重试该题最近一次失败的 OCR Job。

## 9. 健康检查与内部 AI 代理

健康检查：

* `GET /health`
* `GET /api/v1/health`

内部 AI 代理接口：

* `POST /api/v1/internal/ai/ocr/parse`
* `POST /api/v1/internal/ai/analyze/question`

说明：

* 这两个接口由 Go 转发到 Python AI 服务，主要用于内部调试或后端代理。
* 前端业务页面不应直接依赖这些内部 AI 代理接口。

## 10. 当前限制

## 10. P0 单题辅导 Agent

### 10.1 触发动作

`POST /api/v1/questions/{id}/agent-actions`

请求：

```json
{
  "action": "hint",
  "params": {"hintLevel": 1}
}
```

Go 根据所选动作构建题目上下文并调用 Python `/internal/v1/agent/actions`。本接口支持 `diagnose_mistake`、`explain_alternative`、`hint`、`suggest_taxonomy`、`generate_similar_question`、`grade_subjective_answer` 和 `study_review`。Python 返回动作对应的结果和 `completed` / `needs_input` / `needs_review` / `failed` 状态。练习页的主观题评分建议使用下文的练习明细接口。

`diagnose_mistake` 的成功结果包含 `mistakeReason`、`reasonType`、`evidence`、`weaknessTags`、`reviewAdvice`、`uncertainties`。Go 仅在证据充分且题目内容指纹未变化时写入学习状态，不修改掌握度、正确率、错题次数、连续答对和复习日期。AI 失败时保留旧值。

### 10.2 应用 taxonomy 建议

`POST /api/v1/questions/{id}/taxonomy-suggestion/apply`

图片解析完成后，若题目尚未手动设置 taxonomy，Go 会自动读取并校验建议，在事务中应用当前用户可见的顶层分类和标签；用户仍可通过题目更新/标签接口手动调整。该接口保留用于历史数据修复或显式 API 调用，正常前端流程不会要求点击“应用建议”，重复调用幂等；无匹配、候选已删除和越权访问返回明确错误。

Python 侧动作契约、错误结构和 multipart 解析示例见 `ai-service/README.md`。当前未配置真实 provider 时，服务明确返回配置或 provider 错误；单元测试只验证契约，不代表真实模型质量。

## 10.3 P1 AI proposal 与图片追问

`POST /api/v1/questions/{id}/agent-actions` 新增 `generate_similar_question`。请求可带 `params.sourceFingerprint`、`targetDifficulty`、`questionType` 和 `allowedKnowledgePoints`；Go 会把 Python 返回的单题候选持久化为 `AIProposal(status=pending)`。候选只在确认后创建正式 `Question(sourceType=ai_generated)`：

* `GET /api/v1/questions/{id}/ai-proposals/{proposalId}` 查看候选
* `POST /api/v1/questions/{id}/ai-proposals/{proposalId}/confirm` 幂等确认创建
* `POST /api/v1/questions/{id}/ai-proposals/{proposalId}/reject` 放弃候选

确认会重新校验源题指纹、proposal 状态和题型/选项答案契约；过期、拒绝、源题变更均返回 `409 PROPOSAL_NOT_APPLICABLE`，重复确认返回同一 `createdQuestionId`。

`POST /api/v1/questions/{id}/chat` 继续兼容旧 JSON；带图使用 multipart `message` + 重复 `attachments`。Go 先把图片保存到服务端对象存储，再读取已校验的实际字节，以内部 multipart `payload` + `files` 调用 Python；AI 失败只保留用户消息和附件元数据，不写伪成功 assistant 消息。

## 10.4 P1 主观题辅助批改

* `POST /api/v1/practice-sessions/{id}/questions/{orderIndex}/grade-suggestion`：请求 `{ "params": { "maxScore": 10, "rubric": ["观点", "依据"] } }`，返回 Python 类型化评分建议并保存 pending proposal。
* `GET /api/v1/practice-sessions/{id}/questions/{orderIndex}/grade-suggestion/{proposalId}`：查看同一作答版本的评分建议。
* `POST /api/v1/practice-sessions/{id}/questions/{orderIndex}/grade-suggestion/confirm`：请求 `{ "proposalId": "...", "score": 6, "feedback": "..." }`，Go 重新校验作答指纹后应用；重复确认幂等。

评分建议包含 `suggestedScore`、`maxScore`、`criteriaResults`、`strengths`、`missingPoints`、`feedback`、`evidence`、`uncertainties`、`confidence` 和 `requiresHumanReview`。AI 不直接改变最终成绩、掌握度或错题统计；界面使用“AI 建议分数”，最终采用必须人工确认。

## 11. 校准、三级提示与单题笔记

### 原图和解析有效性

* `GET /api/v1/questions/{id}/image`：根据已保存的对象键流式返回原图。无原图或文件不可用为 404，非图片为 415，不接受客户端任意文件路径。
* `PATCH /questions/{id}` 的题干、题型、答案、选项发生变化时，持久化并返回 `analysisStale=true`；保留原图与 `rawOcrText`，保存不调模型。
* `GET /questions/{id}/analysis` 新增 `isStale`。新解析使用独立题面指纹；历史解析在人工校准后同样失效。当前题面重新解析成功后解除标记，正在处理的旧结果不能覆盖新题面和人工答案。

### 三级提示

`agent-actions` 的 `hint` 支持 `params: {"hintLevel":2,"previousHints":["前一级提示正文"]}`，级别为 1/2/3。返回 `hintLevel,hint,nextQuestion,revealsAnswer`。级别不符、泄露标记或命中直接答案检查时，在既有预算内修复；仍不满足则明确失败。前端只展示对应级别且 `completed`、`revealsAnswer=false` 的结果，失败不升级。动作调用使用现有较长 AI 超时配置。

### 复盘教练

`POST /api/v1/questions/{id}/agent-actions` 接收 `{"action":"study_review"}`。此形式使用工作台作答。练习结果页发送 `{"action":"study_review","practiceSessionQuestionId":31}`。Go 校验明细属于本题且会话已交卷，读取持久化的该次答案与可用依据后调用同一个 Python 流程。明细不存在、跨题或尚未交卷返回 HTTP 404 和 `PRACTICE_ATTEMPT_NOT_FOUND`。生成期间会复核证据版本。

| 状态 | 响应 |
| --- | --- |
| `completed` | `result` 含 `reviewFocus`、`evidence: [{source, quote}]`、`reviewSteps`、`selfCheckQuestion`、`selfCheckCriteria`。引用来源为 `question`、`attempt`、`reference_answer` 或 `analysis`。 |
| `needs_input` | `missing_question_stem`、`missing_user_answer`、`missing_review_basis` 表示缺少材料。`attempt_basis_changed` 表示该次作答的题面或参考依据已变化，`missing_attempt_snapshot` 表示旧明细缺少快照，需要先核对。`review_context_changed` 表示生成期间依据更新。 |
| 上游失败 | 沿用 Agent 错误信封。引用或格式修复仍失败时，错误消息含上游代码 `INVALID_OUTPUT`。 |

### 单题笔记

统一使用 `{data: ...}` 包装，笔记内容最多 20000 字，原文快照最多 200000 字。

| 方法与路径 | 请求与行为 |
| --- | --- |
| `GET /questions/{id}/notes` | 返回本题笔记数组，空数组表示没有笔记 |
| `POST /questions/{id}/notes` | `{content,idempotencyKey,sourceKind:"personal"}`；同题同请求键返回同一笔记 |
| `POST /questions/{id}/notes`（AI 摘录） | `{content,idempotencyKey,sourceKind:"ai",sourceMessageId}`；Go 从本题 assistant 消息保存原文。无持久化消息 ID 的动作/解析摘要提供 `sourceSnapshot,sourceLabel` |
| `PATCH /questions/{id}/notes/{noteId}` | `{content,version}`；只改内容，版本递增，保留来源 |
| `DELETE /questions/{id}/notes/{noteId}?version=2` | 删除对应题目、笔记和版本的单条记录 |

返回字段：`id,questionId,content,sourceKind,sourceMessageId?,sourceLabel?,sourceSnapshot?,version,createdAt,updatedAt`。内容/来源无效为 400，题目不存在为 404，编辑/删除记录不匹配或版本过期为 409，数据库失败为 500。新增失败保留原幂等键重试，版本冲突需刷新后重新编辑。笔记不发送给 Python。

## 12. 当前限制

* 当前为单实例模式，不提供注册、登录、账号恢复或多用户隔离。
* PDF 导入、试卷拆题和批次校对接口已从 MVP 移除；当前稳定范围是图片导入和手动文本导入。
* 图片先写入持久化对象存储，再由数据库 worker 异步处理 OCR 和解析；默认适配器为本地对象存储，后续可替换为 S3/MinIO。
* Worker 使用数据库租约、自动退避重试和过期任务接管；暂未引入独立消息队列。
* 分类树当前返回扁平节点数组，不在后端递归嵌套。
* 做题会话已支持多题型；学习状态与五类推荐练习已接入当前 MVP，推荐策略仍是简单规则，后续再迭代。
