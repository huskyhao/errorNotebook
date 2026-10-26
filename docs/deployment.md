# 部署与配置

## Docker 配置选择

| 场景 | 配置文件 | OCR |
| --- | --- | --- |
| 本地 CPU OCR（推荐） | `docker-compose.yml` + `docker-compose.paddleocr.yml` | PaddleOCR |
| 使用远程视觉 OCR | `docker-compose.yml` | 在 `.env` 配置 `OCR_BACKEND=vision` 和 `VISION_*` |
| 禁止外部模型调用的本地验收 | 本地 CPU 配置 + `docker-compose.ocr-only.yml` | PaddleOCR，解析/追问禁用 |
| 小内存服务器与 NPM | `docker-compose.yml` + `docker-compose.server.yml` | 使用远程 OCR，需已有业务镜像 |

### 环境变量

Compose 默认读取仓库根目录 `.env`。首次复制模板，已有文件不要覆盖：

```powershell
if (!(Test-Path .env)) { Copy-Item .env.example .env }
```

已有 AI 配置位于 `ai-service/.env` 时：

```bash
docker compose --env-file ai-service/.env -f docker-compose.yml -f docker-compose.paddleocr.yml up -d --build
```

若同时使用根目录数据库/端口配置，依次传入 `--env-file .env --env-file ai-service/.env`，后面的同名变量优先。后续 `ps/logs/up/down` 使用相同参数。

| 变量 | 默认值 / 说明 |
| --- | --- |
| `FRONTEND_PORT` | `3000` |
| `BACKEND_PORT` | `8080` |
| `AI_SERVICE_PORT` | `8001` |
| `MYSQL_DATABASE` | `erro_notebook` |
| `MYSQL_ROOT_PASSWORD` | 通过 `.env` 设置，首次初始化后更改变量不会自动修改已有数据库密码 |
| `OPENAI_*` | 文本模型地址、密钥、模型名 |
| `VISION_*` | 视觉模型地址、密钥、模型名 |
| `OCR_BACKEND` | 基础配置支持 `auto/vision/paddleocr`；本地覆盖文件固定为 `paddleocr` |

`auto` 优先使用已配置的视觉模型。基础镜像不包含 PaddleOCR；本地 OCR 应使用对应覆盖文件。模型未配置或不可用时会返回错误，不生成演示结果。

## 检查服务

| 入口 | 地址 |
| --- | --- |
| 工作台 | <http://localhost:3000> |
| Go 健康检查 | <http://localhost:8080/health> |
| AI 健康检查 | <http://localhost:8001/internal/v1/health> |
| AI 接口文档 | <http://localhost:8001/docs> |

本地 OCR 的健康响应应包含 `ocrBackend=paddleocr`、`ocrReady=true`，以及 `PP-OCRv5_mobile_det`、`PP-OCRv5_server_rec` 两个模型名。

本地 AI 容器限制为 4 CPU / 4 GiB，模型在启动时下载、加载并预热，之后复用。推理使用专用线程串行执行，最多接受 4 个执行/排队请求，超额返回 `OCR_BUSY`。模型缓存复用、真实 HTTP 测试和阶段耗时见 [AI 服务文档](../ai-service/README.md)与[实测报告](../ai-service/evals/reports/2026-10-26-paddleocr-local.md)。

## 数据持久化

| 数据卷 | 内容 |
| --- | --- |
| `mysql-data` | MySQL 数据 |
| `uploaded-files` | 题目原图和附件 |
| `paddleocr-models` | 本地 OCR 模型缓存 |

卷名默认带 `erro-notebook_` 前缀。更新前备份数据库与上传文件，普通 `docker compose down` 保留数据卷；`down -v` 会删除卷和其中的数据。

重新构建并启动可更新本地代码：

```bash
docker compose -f docker-compose.yml -f docker-compose.paddleocr.yml up -d --build
```

## 本地业务验收

禁止所有外部文本/图片模型调用时，临时追加 `ocr-only` 覆盖：

```bash
docker compose --env-file ai-service/.env -f docker-compose.yml -f docker-compose.paddleocr.yml -f docker-compose.ocr-only.yml up -d
python ai-service/scripts/verify_local_import.py case/MCQ/2.jpg --local-only --analysis-wait 30
```

脚本会新增一条业务题目。本地 OCR 应完成，后续解析会因模型禁用而明确失败；此模式不修改 `.env`。恢复解析能力时，移除 `ocr-only` 覆盖后重新启动。

## 小内存服务器与 Nginx Proxy Manager

构建好的业务镜像和已有 `npm-network` 网络可使用服务器覆盖配置：

```bash
docker compose -f docker-compose.yml -f docker-compose.server.yml up -d --no-build
```

该配置限制各服务内存，MySQL buffer pool 为 128 MiB，Go/AI 调试端口仅绑定到 `127.0.0.1`。NPM 的 Forward Hostname 为 `erro-notebook`、Forward Port 为 `80`；前端不直接发布宿主机端口。

服务器配置将 AI 内存限制为 256MB，不适合与本地 PaddleOCR 覆盖文件叠加。对外仅开放所需的代理端口，业务服务和数据库保持内部访问。

## 常见问题

**首次启动较慢**：正在下载依赖或 OCR 模型。查看 AI 日志，等待健康检查就绪；后续启动会复用模型缓存。

**端口被占用**：在 `.env` 修改 `FRONTEND_PORT/BACKEND_PORT/AI_SERVICE_PORT`。MySQL 默认不发布宿主机端口。

**题干已出现，解析仍在等待**：OCR 和解析独立执行。远程模型的等待时间不计入本地推理耗时。

**配置模型后没有生效**：检查 Compose 读取的是哪份 `.env`，重新执行 `up -d`，并在设置页查看模型状态。

**识别失败或题面有误**：重试识别，或在详情区编辑校准。空白图返回 `OCR_EMPTY_RESULT`，损坏图返回 `OCR_INVALID_IMAGE`；代码、公式和含图题请对照原图核对。
