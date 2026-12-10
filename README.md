<p align="center">
  <img src="frontend/public/line-husky-nobackground.png" width="88" alt="ErroNotebook" />
</p>

<h1 align="center">ErroNotebook</h1>

<p align="center">AI 错题工作台 · 导入、作答、解析与复习</p>

<p align="center">
  <a href="https://errornote.husky36.top/">在线体验</a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="docs/deployment.md">部署指南</a> ·
  <a href="docs/development.md">开发指南</a> ·
  <a href="LICENSE">MIT License</a>
</p>

ErroNotebook 是面向考研 408 与理工科刷题的自部署错题本。导入题目图片后，可在三栏工作台中查看题干、作答、阅读解析和继续追问，并按学科与标签整理、复习错题。

## 功能

- **题目录入**：图片上传、截图粘贴、拖拽导入与手动录入，支持批量图片。
- **文字识别**：本地 PaddleOCR，原图与题面并排校准，支持缩放并保留原始识别证据；修改后标记旧解析，手动重新解析。
- **作答与解析**：支持单选、多选、判断、填空及主观题，生成答案与解题步骤。
- **单题追问**：围绕当前题目继续讨论，支持三级递进提示、错因归纳与相似题；提示模式收起答案与历史回答。
- **单题笔记**：保存、编辑和删除个人笔记或 AI 回答摘录，保留摘录原文和来源，刷新后仍可查看。
- **错题管理**：学科分类、知识点标签、搜索、收藏与归档。
- **复习练习**：今日复习、最近错题、薄弱专项、随机练习和学习统计。

## 快速开始

需要 Docker Engine / Docker Desktop 和 Docker Compose v2。Windows 使用 Linux containers。本地 PaddleOCR 建议给 Docker 分配至少 8 GiB 内存。

### 1. 获取代码

```bash
git clone https://github.com/huskyhao/errorNotebook.git
cd errorNotebook
```

### 2. 配置模型

首次运行时，将 [`.env.example`](.env.example) 复制为 `.env` 并编辑；已有配置请保留。

| 配置 | 用途 |
| --- | --- |
| `OPENAI_BASE_URL`、`OPENAI_API_KEY`、`OPENAI_MODEL` | OpenAI 兼容的文本模型，用于解析、追问等能力 |
| `VISION_BASE_URL`、`VISION_API_KEY`、`VISION_MODEL` | 可选视觉模型，用于图片解析与图片追问 |
| `MYSQL_ROOT_PASSWORD` | 本地数据库密码 |
| `FRONTEND_PORT` | 工作台端口，默认 `3000` |

密钥只保存在服务端 `.env`。本地 OCR 使用 CPU；配置远程模型后，解析与追问可能向该服务发送题目内容或原图。

### 3. 启动

```bash
docker compose -f docker-compose.yml -f docker-compose.paddleocr.yml up -d --build
```

打开 **[http://localhost:3000](http://localhost:3000)**。

首次启动会下载并预热 OCR 模型，后续启动复用缓存。上传完成后可继续导入，题目区域分别显示识别与解析进度。

```bash
# 查看服务状态
docker compose -f docker-compose.yml -f docker-compose.paddleocr.yml ps

# 查看日志
docker compose -f docker-compose.yml -f docker-compose.paddleocr.yml logs -f

# 停止服务，保留数据卷
docker compose -f docker-compose.yml -f docker-compose.paddleocr.yml down
```

模型配置已在 `ai-service/.env` 时，在 `docker compose` 后追加 `--env-file ai-service/.env` 即可复用。更多配置见[部署指南](docs/deployment.md)。

## 技术栈

| 模块 | 技术 | 职责 |
| --- | --- | --- |
| 前端 | React、TypeScript | 三栏工作台与练习界面 |
| 业务后端 | Go、Gin、GORM | API、任务编排和数据持久化 |
| AI 服务 | Python、FastAPI、PaddleOCR | 文字识别、解析与追问 |
| 数据库 | MySQL | 题目、作答、解析和复习记录 |

前端只调用 Go API，Python 作为内部 AI 服务。单题导入流程为：

```text
图片上传 → Go 创建任务 → 本地 OCR → 题干可用 → AI 解析
```

## 文档

- [部署与配置](docs/deployment.md)：Docker、数据卷、模型配置和常见问题。
- [本地开发](docs/development.md)：环境要求、启动、测试与构建。
- [后端 API](backend/API.md) · [AI 服务](ai-service/README.md)。
- [产品与架构](project.md) · [页面设计](webdesign.md)。
- [PaddleOCR 实测报告](ai-service/evals/reports/2026-10-26-paddleocr-local.md)：逐图耗时、质量与已知问题。

## 使用说明

题目工作台提交作答后，可在中栏的「复盘教练」生成复习计划。展开「查看引用依据」可核对原始材料，完成自测后再展开核对要点。点击「存为本题笔记」可以编辑并保存。已有 Python 环境更新分支后需重新安装 `ai-service/requirements.txt`，Docker 启动方式使用 `--build`。

做题中途可以点击「保存并退出」写回已编辑的答案。下次从做题页的「未完成的练习」继续，优先回到第一道未答题。练习在交卷后计入成绩。

练习结果中的「复盘这次作答」引用所选记录，可从「学习统计 → 练习记录」重新打开。客观题缺少当前题面的可靠答案时显示「待核对」，保留作答和掌握度。可在原图对照校准中填写答案，或勾选确认已有答案。统计页的「今日待复习」显示全部到期题数，点击后开始最多 8 道的本轮重做。交卷后可对照前后两次作答及已保存的错因。

练习页上传完成后可继续选图。题干和选项齐全即可开始练习，缺项可直接进入原图对照校准，识别失败可重试。

四种判分情形、到期重做和三张原图的浏览器计时见[单题练习闭环验收](docs/development.md#2026-11-29-单题练习闭环验收)。

- 每次部署使用独立题库，当前不提供注册、登录和多用户隔离。
- 本地 OCR 识别文字；代码字符、公式上下标和图形仍需核对。
- 主观题支持人工批改；PDF 导入与整卷拆题暂不支持。
- MySQL、上传图片和 OCR 模型均使用持久化数据卷。

## 贡献

欢迎通过 [Issues](https://github.com/huskyhao/errorNotebook/issues) 反馈问题，或提交 Pull Request。开发前请阅读 [AGENTS.md](AGENTS.md)，并运行与改动相关的测试。

## 许可证

[MIT](LICENSE) © Hao Chen
