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

### 2026-11-29 单题练习闭环验收

本次使用独立 MySQL 8.4 实例、独立上传目录和本机 Edge，分别验收判分、复盘和图片识别。Go 持久化回归另外按测试创建并清理 `erro_test_*` 库。

**判分与学习状态。** 用四道相同结构的单选题隔离场景，每次从掌握度 2、错题 0、连对 0 开始，在浏览器选 B 并交卷。表中“计入成绩”表示正确题数 / 可判题数。

| 交卷时的依据 | 结果页 | 计入成绩 | 错题次数 | 连对次数 | 掌握度 |
| --- | --- | --- | ---: | ---: | ---: |
| 缺少参考答案 | 待核对 | 0 / 0，正确率显示 — | 0 | 0 | 2 |
| 仅存上一版本的 AI 答案 A | 待核对 | 0 / 0，正确率显示 — | 0 | 0 | 2 |
| 人工确认当前题面答案为 B | 正确 | 1 / 1 | 0 | 1 | 3 |
| 当前有效答案为 A | 错误 | 0 / 1 | 1 | 0 | 1 |

这四次合计答对 1 道、可判 2 道，正确率 50%。单题结果和学习状态从 Go 回读。过期 AI 记录是数据库夹具。独立库回归另覆盖当前 AI 给出 A、人工 B 与 AI A 冲突、原有连对 1 及到期日的保留、题面修改和旧记录读取。对同一题号依次撤去答案、放入过期 AI 答案、确认 B、再确认 A，并在每轮前将掌握度设为 2，四次结果与表一致。最后重新打开这四条记录，原判定与分母均保留。在第二题写入时注入数据库错误后，第一题的修改一并回滚。并发重交两次后，每题仅新增一次错题记录。

**复盘与重做。** 对现场编写的集合题，首次只在练习页选 A。统计页打开到期重做后，交卷前看不到旧答案和错因。第二次选 B，交卷后看到上次 A、本次 B 及已保存的“遗漏集合中的元素”。先后从两条提交记录请求真实 `deepseek-v4-pro`，核对两份引用中的“本次作答”分别为 A、B，参考答案均为 A。自测核对要点默认折叠，第二份复盘存为笔记后从 Go 回读。历史题面或依据改变、跨题明细和未交卷明细由独立库回归覆盖。

**复习计数。** 在同一独立库将到期题量依次设为 0、3、12。浏览器显示的总数依次为 0、3、12，本次可进入的题数依次为 0、3、8。零题时入口禁用，超过上限按到期时间和题号取前 8 道。

**真实图片。** 从练习页文件选择事件计时，直到 Go 返回上传回执、页面渲染出可选题卡或校准入口。本机 PaddleOCR 使用 4 个 CPU 线程、已预热的 `PP-OCRv5_mobile_det` 和 `PP-OCRv5_server_rec`，三张原图各跑两轮。表内从左到右是首次验收和最终构建在另一份独立测试库上的复测。

| 样图 | 上传回执 | 页面可操作 | 影响解题的识别结果 |
| --- | ---: | --- | --- |
| `case/MCQ/19.png` 就餐哲学家 | 9 / 19 ms | 13.752 / 12.280 秒显示校准入口 | C 标号缺失，C 正文并入题干。打开原图，纠正题干并补回 C，两轮分别在上传后 14.052 / 12.591 秒看到可选题卡，随后进入 A/B/C/D 四选项练习。校准由脚本按原图录入，该时长不代表人工阅读速度。 |
| `case/MCQ/8.png` 递归代码 | 14 / 10 ms | 12.197 / 10.998 秒可选 | 原文 `x > 0` 被识作 `x>θ`，三元运算符出现全角 `？`。四个选项齐全，页面提示核对代码符号。 |
| `case/MCQ/18.png` i 节点寻址 | 9 / 9 ms | 18.799 / 16.063 秒可选 | 原图四项是 2 的 24、32、34、48 次幂，识别输出依次为 `2²4`、`232`、`234`、`248`。页面提示核对上下标。 |

图片验收进程关闭了外部文本和视觉模型，后续解析返回未配置，题卡仍可使用。解析进行中即可作答、失败重试、切题取消旧轮询、离页后恢复及批量部分失败另用受控响应回归。复盘的真实模型验收使用上述集合题。三张图片的远程视觉识别质量、完整图文解析耗时和大样本准确率尚未验证。

自动化验收通过 Go 全量测试（含独立 MySQL 集成）与 `go vet ./...`、Python 58 项离线测试、前端 9 个套件共 32 项测试、TypeScript 检查和生产构建。

同一台机器复测 API 可在独立环境启动本地 PaddleOCR 与 Go，从仓库根目录运行以下命令。将两个地址换成本次 Go 和它实际连接的 Python 端口。脚本会在该题库创建题目，在 `logs/` 记录上传、可作答或需校准的耗时及 OCR 题面。API 以 250 ms 间隔观测，浏览器渲染计时见上表。

```powershell
python ai-service/scripts/verify_local_import.py case/MCQ/8.png --base http://127.0.0.1:33462/api/v1 --ai-base http://127.0.0.1:33463 --local-only --analysis-wait 60
```

### 2026-12-10 未完成练习续做验收

Edge 使用生产前端、Go 和独立 MySQL 8.4.8 完成一组三题练习。在第一题填写 `6`，第二题勾选 `A,B`，直接点击「保存并退出」。做题首页显示已答 2/3。此时从 Go 回读，两份答案已保存，第三题仍未答，成绩为 0/0，三道题的学习状态与练习前一致。

刷新首页并继续该练习后，页面定位到第三题。再刷新仍停在第三题，返回前两题能看到原答案。第三题填写 `5` 并交卷后，成绩为 3/3，每题的连对次数均增加 1，未完成列表中不再显示该练习。

前端离线回归另覆盖第二题写入失败后保留草稿、重试只补写失败的答案，以及只有跳过题或全部已答时的恢复位置。推荐接口的独立数据库回归使用 18 道不可练题和 8 道可练题，核对五组推荐均能开练。将其余 8 道也设为不可练后，接口返回本轮可练 0 道、到期总数 26 道。统计页的组件测试另验证了全部到期题均不可练时仍显示总数并禁用入口。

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
