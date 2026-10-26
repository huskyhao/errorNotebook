# ErroNotebook Backend

Go + Gin + GORM REST API server — the sole business entry point for the ErroNotebook platform.

## Architecture

```
[React SPA :3000] --> [Go+Gin backend :8080] --> [Python FastAPI ai-service :8001]
                            |
                         MySQL
```

The backend handles all business logic, persists domain entities (questions, analyses, jobs, chat, taxonomy), and calls the Python ai-service internally for OCR and LLM analysis. The frontend never calls ai-service directly.

## Tech stack

- **Go 1.26** — language
- **Gin** — HTTP framework
- **GORM** — ORM with MySQL driver
- **MySQL** — primary data store

## Project structure

```
backend/
├── cmd/server/main.go              # entry point
├── internal/
│   ├── config/config.go            # env var loading (.env support)
│   ├── database/
│   │   ├── mysql.go                # MySQL connection
│   │   └── migrate.go             # GORM auto-migration
│   ├── handlers/
│   │   ├── router.go              # Gin router, CORS, route registration
│   │   ├── question.go            # question CRUD + import + answer handlers
│   │   ├── question_ai.go         # internal AI passthrough endpoints
│   │   ├── taxonomy.go            # category & tag handlers
│   │   └── health.go              # health check
│   ├── services/
│   │   ├── question_service.go    # question import/OCR/CRUD logic
│   │   ├── question_ai_service.go # AI passthrough orchestration
│   │   ├── job_service.go         # job lifecycle
│   │   └── taxonomy_service.go    # category & tag logic
│   ├── repository/
│   │   ├── question_repository.go
│   │   ├── analysis_repository.go
│   │   ├── chat_repository.go
│   │   ├── job_repository.go
│   │   └── taxonomy_repository.go
│   ├── models/
│   │   ├── question.go            # Question, QuestionOption, QuestionAsset
│   │   ├── analysis.go            # Analysis
│   │   ├── taxonomy.go            # Category, Tag, QuestionTag
│   │   └── doc.go                 # Job, ChatMessage
│   └── integrations/ai/client.go  # HTTP client for ai-service
└── pkg/response/response.go       # unified JSON response helpers
```

## Prerequisites

- Go 1.26+
- MySQL 8.0+ (a running instance with an empty database)

## Quick start

### 1. Clone and navigate

```bash
cd backend
```

### 2. Configure environment

Copy the example env file and edit it:

```bash
cp .env.example .env
```

Edit `.env` with your settings:

| Variable | Required | Default | Description |
|---|---|---|---|
| `PORT` | No | `8080` | Server listen port |
| `MYSQL_DSN` | **Yes** | — | MySQL connection string |
| `AI_SERVICE_BASE_URL` | **Yes** | — | Python ai-service base URL |
| `AI_SERVICE_TIMEOUT_SECONDS` | No | `15` | Timeout for ai-service calls |

Example `.env`:

```
PORT=8080
MYSQL_DSN=root:password@tcp(127.0.0.1:3306)/erro_notebook?charset=utf8mb4&parseTime=True&loc=Local
AI_SERVICE_BASE_URL=http://127.0.0.1:8001
AI_SERVICE_TIMEOUT_SECONDS=15
```

The config loader checks `.env` first in CWD, then in `backend/`. Existing environment variables take precedence over `.env` values.

### 3. Create the database

```sql
CREATE DATABASE erro_notebook CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
```

Tables are auto-created by GORM on startup — no manual migrations needed. This is a single-instance application: all questions, categories, tags and learning data belong to the local deployment.

### 4. Install dependencies

```bash
go mod download
```

### 5. Run

```bash
go run ./cmd/server/
```

Or build and run:

```bash
go build -o server ./cmd/server/
./server
```

The server starts with a log line like:

```
backend server listening on :8080
```

Make sure the Python ai-service is also running (on the URL configured in `AI_SERVICE_BASE_URL`).

## API overview

All endpoints under `/api/v1`. For full details see [API.md](./API.md).

| Method | Path | Description |
|---|---|---|
| `GET` | `/health` | Health check |
| `POST` | `/api/v1/questions/import` | Upload an image/manual question and enqueue OCR |
| `GET` | `/api/v1/questions` | List questions (with filters) |
| `GET` | `/api/v1/questions/:id` | Get question detail |
| `PATCH` | `/api/v1/questions/:id` | Update question fields |
| `DELETE` | `/api/v1/questions/:id` | Delete question and all related data |
| `POST` | `/api/v1/questions/:id/answer` | Submit user answer |
| `POST` | `/api/v1/questions/:id/analyze` | Trigger AI analysis |
| `GET` | `/api/v1/questions/:id/analysis` | Get latest analysis |
| `POST` | `/api/v1/questions/:id/chat` | Send a question-scoped chat message and optional image attachments |
| `GET` | `/api/v1/jobs/:jobId` | Get job status |
| `POST` | `/api/v1/jobs/:jobId/retry` | Retry a terminal failed job |
| `GET` | `/api/v1/categories` | List categories |
| `POST` | `/api/v1/categories` | Create category |
| `GET` | `/api/v1/tags` | List tags |
| `POST` | `/api/v1/tags` | Create tag |

Internal passthrough (under `/api/v1/internal/ai/`):

| Method | Path | Description |
|---|---|---|
| `POST` | `/internal/ai/ocr/parse` | OCR parse relay to ai-service |
| `POST` | `/internal/ai/analyze/question` | Analysis relay to ai-service |

## Response format

All responses use a unified JSON envelope:

```json
{"data": {...}}
{"error": "message"}
```

## Tests

```bash
go test ./...
```

The service and repository layers include unit tests; run the command above before delivery.

## OCR 耗时日志

应用日志使用 `[UTC]` 标记和微秒时间戳。OCR 以 `job`、`question_id`、`trace_id` 关联 Python 日志；`trace_id` 包含 job 和重试次数。关键事件：

- `task.claimed`：`ready_wait_ms` 表示从任务可执行时间到当前领取的等待，`job_age_ms` 表示任务创建至今的总时长。重试退避不计入 `ready_wait_ms`；租约回收场景仍需结合 `attempt` 判断。
- `ocr.image_prepared`：从本次 OCR 开始到图片读取、临时文件准备完成的耗时。
- `ocr.ai.started/completed`：调用 Python 的总耗时及其返回的 `ocr_ms/backend_ms/parser_ms/refine_ms`；这些内部耗时已包含在调用总耗时内。
- `ocr.persisted`：题干、选项保存完成的耗时；此后题干可被前端下一次轮询读到。
- `ocr.pipeline.completed/failed`：本次 OCR 执行总耗时，失败时包含停留阶段。`task.completed/failed` 另记录整个 worker 任务耗时。
- `analysis.ai.started/completed/failed`：独立记录自动解析，避免把解析等待误算成 OCR。

本机直接运行时，可在 `backend/` 保存终端日志，便于后续读取：

```powershell
New-Item -ItemType Directory -Force .\logs | Out-Null
go run ./cmd/server/ 2>&1 | Tee-Object -FilePath .\logs\backend.log -Append
```

`logs/` 已被 Git 忽略。Python 自带文件日志位于 `ai-service/app/.log/`；Go 默认仍输出终端。Docker 运行时，在项目根目录执行以下命令更新两端镜像并复现，再保存最近十分钟的容器日志：

```powershell
docker compose up -d --build backend ai-service
New-Item -ItemType Directory -Force .\logs | Out-Null
docker compose logs --since 10m --timestamps backend ai-service | Set-Content -LiteralPath .\logs\ocr-run.log -Encoding utf8
```

生产环境若使用 `docker-compose.server.yml`，构建、重启、取日志时沿用对应的 Compose 文件组合；本轮没有部署服务器。上传本身和浏览器呈现时间不包含在 Python `ocrMs` 中；若后台耗时明显小于体感，需要继续结合浏览器 Network 和 1.2 秒轮询间隔排查。

## Single-instance data model

The backend does not create users, accounts, login state, cookies or browser sessions. The frontend calls the Go API directly, and all data in the configured MySQL database belongs to this deployment. Categories and tags are ordinary instance-wide vocabulary and can be edited from the workbench.

## Current limitations

- Uploaded images use the durable local object-storage adapter by default; an S3/MinIO adapter can be added behind the same interface
- OCR and analysis run through database-backed workers with automatic retry and lease recovery; a distributed queue is not used yet
- No account, registration, login, OAuth or cross-device identity flow; deploy a separate instance when data isolation is required
- Chat messages are persisted per question and forwarded to the Python AI service; when the AI service is unavailable, the request fails with an actionable error and no assistant reply is fabricated
- PDF import and paper-splitting APIs are intentionally excluded from the current MVP
- The local object-storage adapter is scoped by `questions/{questionId}`; S3/MinIO remains a future adapter
