# 本地开发

## 环境

| 依赖 | 建议版本 |
| --- | --- |
| Node.js | 22（与前端 Docker 构建一致） |
| Go | 1.26+ |
| Python | 3.12（与 AI 镜像一致） |
| MySQL | 8.4 |

前端仅访问 Go，Go 通过内部 HTTP 调用 Python。Docker 全栈启动见[部署指南](deployment.md)。

## 原生启动

先准备 MySQL 数据库：

```sql
CREATE DATABASE erro_notebook CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
```

### AI 服务

复制 `ai-service/.env.example` 为 `ai-service/.env`，填写模型配置。下例为 Windows PowerShell；macOS/Linux 使用 `source .venv/bin/activate` 激活虚拟环境。

```powershell
cd ai-service
python -m venv .venv
.\.venv\Scripts\Activate.ps1
pip install -r requirements.txt
uvicorn app.main:app --reload --host 0.0.0.0 --port 8001
```

基础依赖不包含 PaddleOCR。CPU OCR 推荐使用 Docker 配置，固定依赖见 `requirements-paddleocr.txt` 与 Linux/Python 3.12 验证的锁文件。原生环境使用 `OCR_BACKEND=vision` 时需要配置 `VISION_*`。

### Go 后端

复制 `backend/.env.example` 为 `backend/.env`，按本机数据库配置：

```dotenv
PORT=8080
MYSQL_DSN=root:password@tcp(127.0.0.1:3306)/erro_notebook?charset=utf8mb4&parseTime=True&loc=Local
AI_SERVICE_BASE_URL=http://127.0.0.1:8001
```

```bash
cd backend
go mod download
go run ./cmd/server/
```

### 前端

```bash
cd frontend
npm install
npm start
```

默认访问 <http://localhost:3000>，API 地址为 `http://localhost:8080/api/v1`，可通过 `REACT_APP_API_BASE_URL` 修改。

## 测试与构建

在对应子目录执行：

```bash
# frontend/
npm test -- --watchAll=false --runInBand
npm run build

# backend/
go test ./...
go vet ./...

# ai-service/
python run_tests.py
```

前端回归覆盖上传按钮恢复、后台识别/解析更新、取消旧轮询、上传失败与批量进度。单元测试使用隔离响应，真实 OCR 结果见下方专项验收。

## 真实 OCR 测试

启动本地 PaddleOCR 后，从根目录执行：

```bash
python ai-service/scripts/benchmark_ocr_http.py case/MCQ case/Subjective/20.png --expected-backend paddleocr --save-responses --label local-check
python ai-service/scripts/benchmark_ocr_http.py case/MCQ/2.jpg case/MCQ/6.png case/Subjective/20.png --expected-backend paddleocr --repeat 3 --concurrency 2 --save-responses --label concurrent
```

样图由使用者自行放在已忽略的 `case/`，不随仓库发布。汇总输出到 `logs/`，完整识别结果仅在显式启用后保存在 `case/.results/`。这些测试不创建业务题目，也不包含后续解题耗时。

[本地实测报告](../ai-service/evals/reports/2026-10-26-paddleocr-local.md)记录模型、样本、质量问题和统计口径。

## 代码入口

- `frontend/src/pages/`：页面与业务交互。
- `frontend/src/components/`：工作台、题目详情、对话等组件。
- `backend/internal/`：handler、service、repository、模型与 AI 适配。
- `ai-service/app/`：FastAPI 路由、schema、OCR 与模型服务。

[后端 API](../backend/API.md) · [后端开发说明](../backend/README.md) · [AI 服务文档](../ai-service/README.md)
