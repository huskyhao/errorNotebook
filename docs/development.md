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

新增回归覆盖：三级提示递进、同级失败重试、切题时的异步结果隔离、两栏隐藏答案、原图缩放与校准后解析失效，以及笔记保存防重、来源保留、编辑和删除。

持久化集成测试需要单独的测试 MySQL：设置 `TEST_MYSQL_DSN` 后执行 `go test ./...`。测试连接必须具备创建/删除数据库权限；测试会创建唯一命名的 `erro_test_*` 数据库、完成迁移和断言后仅删除自身创建的数据库，不读写 DSN 中原有业务表。未设置变量时这些集成测试明确跳过，普通单元测试继续运行。

```powershell
# backend/；使用独立的本地测试实例
$env:TEST_MYSQL_DSN='root:test_password@tcp(127.0.0.1:33307)/?charset=utf8mb4&parseTime=True&loc=Local'
go test ./...
```

浏览器验收应使用独立题库：含图题编辑补齐选项并保存，核对列表/详情、原图/OCR 和历史解析标记；依次请求三级提示，切题、重试并主动查看解析；分别创建个人笔记与 AI 摘录，刷新后编辑、删除，确认题间隔离。离线夹具只能验证交互与持久化，提示深度和是否透露最后一步必须另用真实模型逐级阅读确认。泄露检查为提示词与启发式校验，不能保证所有题型的间接剧透都被自动识别。

### 2026-10-27 本地验收基线

* 离线：前端 8 个套件、21 项测试，TypeScript 检查与生产构建；Go 全量测试与 vet；Python 54 项测试。MySQL 集成测试实际使用独立容器执行，覆盖幂等新增、版本冲突、题间隔离、来源快照、原始 OCR 保留、旧解析失效，以及解析期间校准不被旧结果覆盖。
* 浏览器：1600×1000 桌面三栏，使用 `case/MCQ/2.jpg` 复制件与明确标注的离线题面/旧解析夹具，完成原图缩放、补齐选项、保存同步、过期提示、无原图编辑；个人笔记与 AI 摘录保存、刷新回读、编辑和删除。该校准验收未重新运行 OCR，不代表 OCR 质量提升。
* 真实模型：现有配置的 `deepseek-v4-pro`，一道人工作出的非空二叉树空指针题，经 React → Go → Python 逐级获取 3 个提示，约 7.84 / 29.64 / 28.79 秒。人工阅读确认：1 级指向指针域和边数，2 级给出求差步骤，3 级给出 `2n-(n-1)` 并保留化简与选项判断。用户主动生成的完整解析约 11.75 秒，结论为 `n+1`；其真实摘要另存笔记后刷新可回读。临时验收进程仅限制输出上限为 3000 tokens、动作超时为 180 秒，复用原 provider/model/凭据且未改写配置文件。
* 范围限制：真实模型只验证了上述单题，代码题、公式题和其他题型的提示深度尚未做大样本内容验收。提示进度仅在当前页面内按题隔离，刷新后从 1 级开始；笔记则持久化。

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
