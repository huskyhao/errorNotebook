# 2026-10-26 本地 Docker PaddleOCR 性能与质量验收

## 结论与范围

本机真实 PaddleOCR 已接入，前端仍只访问 Go，Go 编排和持久化，Python 执行本地 CPU OCR。默认选择 **PP-OCRv5_mobile_det + PP-OCRv5_server_rec**。这仍是普通文字检测/识别，没有安装或加载公式识别、文档理解、视觉语言模型流水线。

同批 20 张原图最终顺序测试：OCR 中位数 **1.316 秒**、平均 **2.928 秒**、样本 P95 **3.409 秒**、最长 **31.547 秒**；历史远程视觉转写对应为 **11.04 / 17.79 / 54.30 / 67.99 秒**。19 张比历史同图更快，`19.png` 因远程结构修整超时反而比原远程 OCR 慢。不能宣称所有输入都稳定低于两秒。

本地原生推理（含结果行恢复）中位数 **1.245 秒**，平均 **1.405 秒**，最长 **3.392 秒**；规则解析 0～1 ms。最终 20 次只有 `19.png` 调用了 1 次远程文本结构修整，耗时 **30.198 秒**，因此该图的整个 OCR 管线不属于纯本地处理。其余 19 次未调用远程模型。

**质量有损，必须保留校准。** 20 次均 HTTP 成功、题干非空；18/19 选择题恢复 A–D 四个选项，`19.png` 只有 A/B/D，带缺 C/边界警告和结构置信度 0.62。`8.png` 的代码比较字符与 `18.png` 的上下标存在明确错误。不能把 20/20 HTTP 成功写成 100% 准确率；没有逐字符金标，也没有 CER/WER 结论。

适合作为本机默认 OCR，前提是展示原图、质量提示、失败重试与人工校准。需要精确公式排版、代码语法或图形理解时，使用获授权的视觉模型或人工核对。本轮不修改线上部署，尤其不能把此配置装入服务器原有的 256MB AI 容器。

## 环境、版本与统计口径

- 日期：北京时间 2026-10-26，原始 run ID 和日志采用 UTC。
- Docker Desktop Linux amd64：29.7.2，20 个逻辑 CPU、约 15.5 GiB 可用给 Docker；AI 配额 **4 CPU / 4 GiB**，推理线程 4。
- Python 3.12，PaddlePaddle 3.2.2、PaddleOCR 3.3.2、PaddleX 3.3.10、NumPy 2.2.6、OpenCV contrib 4.10.0.84；95 个实际分发版本见 `requirements-paddleocr.lock.txt`，镜像会按该锁文件校准依赖。
- 模型在启动时加载和可选预热，单个 predictor 只在专用线程运行，排队和执行合计最多 4 个；避免并发调用同一原生推理对象，超额返回 `OCR_BUSY`。
- 预处理：读取 EXIF 方向，较小截图最多放大 2 倍，检测最长边限制 1280；原始图片不改写。`2.jpg` 带 EXIF orientation=6，因此没有额外加载文档方向模型也能恢复正向。
- 输入：`case/MCQ/` 19 张，加 `case/Subjective/20.png`，共 20 张。真实内部 HTTP 顺序测试，不含 Go 排队、后续解析或浏览器呈现。
- P95 为 nearest-rank：排序后第 `ceil(n×0.95)` 个；n=20 时取第 19 个。P95 不等于最大值，也不是 SLA。毫秒计时使用单调时钟；不足 1 ms 的规则阶段可记为 0。
- 历史远程数据来自 [前一份报告](2026-10-26-ocr-latency.md)，模型 Qwen/Qwen3-VL-32B-Instruct，原运行方式是宿主机 Python；并非同时段随机交叉试验，因此只作这批样例的实际对照。
- `ocrMs` 包含 `backendMs + parserMs + refineMs` 等开销；`backendMs` 内又含 `queueMs/decodeMs/inferenceMs`，不能重复相加。`ocrConfidence/textBlocks` 保留真实本地识别分数；metadata 的置信度仍可因结构缺损下降，两者分开记录。视觉后端旧的 0.9 不是可比较的校准分数。

## 首次下载、启动与稳定延迟

| 阶段 | 本机观测 | 说明 |
| --- | ---: | --- |
| 默认两个模型在隔离空缓存下载/解压 | 9.319 秒 | 仅官方模型下载，不含 pip/镜像构建，也不代表固定网络速度 |
| 默认模型已有缓存、无预热进程初始化 | 4.788 秒 | 包含 import 与 predictor 创建，不含图片请求 |
| 该进程首次 `6.png` HTTP | 1.156 秒 | OCR 1.148 秒，推理 1.131 秒，无二次调用 |
| 后续完整 20 图 | 中位 1.316 秒 | 见下表，保留异常修整长尾 |
| 重启缓存验证 | 下载 0；初始化 6.551 秒；预热 0.160 秒 | 模型 6 个文件的 SHA256 与重启前完全一致 |

首次构建还需要 CPU wheel 和系统依赖，不能计为 OCR 请求延迟。模型持久在 `erro-notebook_paddleocr-models` volume；缓存缺失、下载/初始化失败返回 503，绝不静默切远程转写或 Mock。独立下载测试使用该卷内隔离目录，不删除已有模型。

## 逐图结果

所有行使用相同默认模型；状态均 completed，是否可直接使用另看质量列。秒为单位，置信度为真实 OCR 均分，非正确概率。

| 图片 | OCR 总计 | 本地推理 | 历史远程 OCR | OCR 置信度 | 题型 / 选项数 | 二次调用 | 人工核对与告警 |
| --- | ---: | ---: | ---: | ---: | --- | ---: | --- |
| `MCQ/1.jpg` | 0.941 | 0.930 | 18.539 | 0.9753 | 单选 / 4 | 0 | 否定词恢复；mobile 曾漏字；ocr_exam_ui_noise_removed |
| `MCQ/2.jpg` | 0.899 | 0.883 | 11.579 | 0.9594 | 单选 / 4 | 0 | EXIF 方向恢复；导航清理；图形未理解；ocr_exam_ui_noise_removed, ocr_math_layout_review_recommended, diagram_detected |
| `MCQ/3.png` | 0.856 | 0.840 | 6.394 | 0.9885 | 单选 / 4 | 0 | 题干/选项可用；diagram_detected |
| `MCQ/4.png` | 1.604 | 1.589 | 12.743 | 0.9831 | 单选 / 4 | 0 | 数值和 GB/s 保留；ocr_math_layout_review_recommended |
| `MCQ/5.png` | 1.840 | 1.836 | 23.185 | 0.9732 | 单选 / 4 | 0 | 数值和 bit 保留；ocr_math_layout_review_recommended |
| `MCQ/6.png` | 1.059 | 1.048 | 6.713 | 0.9707 | 单选 / 4 | 0 | 四组初值保留；ocr_math_layout_review_recommended |
| `MCQ/7.png` | 0.894 | 0.884 | 54.303 | 0.9551 | 单选 / 4 | 0 | 序列与标号保留；ocr_math_layout_review_recommended |
| `MCQ/8.png` | 0.793 | 0.775 | 7.047 | 0.9586 | 单选 / 4 | 0 | 0→θ、全角标点，须校准代码；ocr_code_review_recommended, ocr_math_layout_review_recommended |
| `MCQ/9.png` | 1.165 | 1.154 | 9.479 | 0.9738 | 单选 / 4 | 0 | A–D 恢复；— |
| `MCQ/10.png` | 0.671 | 0.661 | 2.719 | 0.9783 | 单选 / 4 | 0 | 文字/选项可用；— |
| `MCQ/11.png` | 1.038 | 1.024 | 7.136 | 0.9828 | 单选 / 4 | 0 | 保留原图中的地址写法，不推断掩码；ocr_math_layout_review_recommended |
| `MCQ/12.png` | 0.806 | 0.793 | 10.356 | 0.9737 | 单选 / 4 | 0 | Optimal 标号恢复；— |
| `MCQ/13.png` | 1.820 | 1.808 | 22.908 | 0.9883 | 单选 / 4 | 0 | 数值/单位保留；ocr_math_layout_review_recommended |
| `MCQ/14.png` | 3.409 | 3.392 | 33.612 | 0.9877 | 单选 / 4 | 0 | 长题干、十六进制地址保留；ocr_math_layout_review_recommended, diagram_detected |
| `MCQ/15.png` | 1.846 | 1.832 | 13.625 | 0.9648 | 单选 / 4 | 0 | 请求序列保留；ocr_math_layout_review_recommended |
| `MCQ/16.png` | 2.345 | 2.331 | 10.302 | 0.9317 | 单选 / 4 | 0 | 分式变量/顺序保留，须核对运算符；ocr_math_layout_review_recommended |
| `MCQ/17.png` | 1.466 | 1.449 | 9.896 | 0.9558 | 单选 / 4 | 0 | 陈述(a)(b)(c)留在题干；核对括号；— |
| `MCQ/18.png` | 1.983 | 1.970 | 16.817 | 0.9578 | 单选 / 4 | 0 | 幂/上下标丢失，须校准；ocr_math_layout_review_recommended |
| `MCQ/19.png` | 31.547 | 1.336 | 10.494 | 0.9855 | 单选 / 3 | 1 | C 标号缺失与换行边界；必须校准；options_incomplete, missing_options_C, llm_refine_failed |
| `Subjective/20.png` | 1.573 | 1.561 | 67.990 | 0.9581 | 主观 / 0 | 0 | BTNode、BSTNode 和 * 恢复；仍核对代码；ocr_code_review_recommended, diagram_detected |

## 模型对照与质量取舍

先实际测试 mobile_det + mobile_rec，首轮中位 0.627 秒，但存在装饰字符/小写标号误拆、拍照题漏掉关键否定词、代码结构名大小写错误；5 次远程修整导致约 31 秒长尾。之后用坐标合并同行、EXIF、截图放大、受限装饰前缀与小写标号恢复来减少误触发，仍保留空题干、重复标号、真缺项和不明确续行保护。

普通 server_rec 在代表性同图里修复了 `1.jpg` 的关键漏字和 `20.png` 的结构类型名；模型本身约 81MB，仍只有文字识别。它比 mobile_rec 慢，因此默认选择是质量/CPU 延迟的实测折中，没有默认加载更大的文档流水线。不同中间轮同时包含规则或预处理变化，不能把整轮差值都归因于模型。

`BTNode`：历史远程转写曾成 `BNode`，最终默认识别正确；`BSTNode` 和指针 `*left,*right` 也保留。代码题保留行与推导缩进，但 `8.png` 仍将 0 识别成 θ，含全角标点，不能当可编译代码。`18.png` 的幂被展平成普通数字或不完整上标。`2.jpg` 的文字与四选项可用，图形语义未被本地 OCR 理解，原图引用仍保存。`17.png` 的陈述项 (a)/(b)/(c) 保持在题干中，不冒充 A/B/C 选项；个别括号仍需核对。

默认前端显示代码/公式核对提示；实际缺项仍展示待校准。二次修整只接收 OCR 文本与结构，不进行第二次图片转写，单独限制为 30 秒/2000 token，不影响原解析和聊天预算。`19.png` 的修整失败后保留真实原文与告警，没有编造缺失 C。

## 重复、并发与资源

`2.jpg / 6.png / 20.png` 各重复 3 次，先顺序再并发 2，共两组各 9 次，均零失败、零二次模型调用：

| 组别 | OCR 中位 / 均值 / 最大 / P95 | 队列 | 健康请求 |
| --- | --- | --- | --- |
| 顺序 9 次 | 1.103 / 1.142 / 1.441 / 1.441 秒 | 全部 0 ms | 48 次成功；最大 18.61 ms |
| 并发 2，9 次 | 2.278 / 2.157 / 2.607 / 2.607 秒 | 0～1.483 秒 | 49 次成功；最大 18.73 ms |

并发等待增加是单 predictor 串行保护的预期排队；没有用增加 worker 伪造单张加速。完整 20 图期间 272 次健康请求均成功，最大 19.42 ms；FastAPI 事件循环可继续服务其他请求。

Docker stats 采样观测 CPU 峰值约 **401.9%**（约 4 核），内存约 **1.23～1.54 GiB**，推理后空闲约 **1.30 GiB**。这是采样值而非严格瞬时峰值；首次 import/下载构建不在这段样本里，后半段包含浏览器工具等待期间的空闲观测。4 GiB 配额没有 OOM，未使用生产的 256MB 限制。

真实空白 PNG 返回 HTTP 422 / `OCR_EMPTY_RESULT`（105 ms），损坏图片返回 HTTP 400 / `OCR_INVALID_IMAGE`（24 ms）。初始化失败、队列满及取消后不提前释放 predictor 槽位另有单测；单测不替代以上真实 OCR 成绩。

## 本地业务与浏览器验收

- 原数据库已有题目保留。只新增三条验收记录：ID 2（`6.png`）、ID 3（`2.jpg`）、ID 4（空白失败与明确标记的人工校准测试）；没有把 20 图全量导入题库，没有删除用户数据。
- ID 2 从浏览器上传：Go 等待 2.010 秒、Python OCR 1.146 秒、Go AI HTTP 1.152 秒、题干/四选项入库 12 ms。浏览器自动显示题干时仍为“已识别 / 解析中”，无需手动刷新，截图在忽略目录。
- 同一次 ID 2 后续真实远程视觉解析用时 **78.486 秒**（Python LLM 78.483 秒），最终已保存并显示 needs_review；这不是本地 OCR 耗时。工具文件选择调用曾长时间等待，整次浏览器工具墙钟时间不作为上传/呈现性能成绩。
- 追加含图远程解析被自动审批拦截，原因是原图会发往外部视觉服务。没有换路径绕过；改用显式 `ocr-only` 配置，在 health 确认文本/视觉均禁用后做 ID 3/4 的本地业务验证。
- ID 3 经浏览器同源 Nginx → Go → MySQL Job → 本地 OCR：上传响应 19 ms，0.25 秒轮询首次读到非空题干/四选项为 **1.863 秒**。保留 `questions/3/original.jpg` 与含图标记；后续解析因验收配置禁用而明确 `AI_CONFIG_MISSING`，不冒充完整 AI 成功。
- ID 4 空白识别明确失败，页面重试后仍展示 `OCR_EMPTY_RESULT` 原因，可人工编辑。人工题干保存后 `parseSource=manual_corrected`、OCR completed、analysis pending；页面显示“已人工校准 / 待解析”和手动生成解析入口，原失败 Job 仍保留 failed。
- 修复了 OCR 排队/失败时仍显示“解析中”的误导；题干可用后才展示独立解析等待，校准不会自动外发原图。
- 模型缓存已重启核验：摘要一致、0 下载，后台数据库待执行 Job 数为 0 后恢复原 LLM 配置。Go/MySQL/前端/AI 都继续运行；本轮没有部署线上。

## 复现

本机模型配置已有 `ai-service/.env`，文件与密钥未改写：

```powershell
docker compose --env-file ai-service/.env -f docker-compose.yml -f docker-compose.paddleocr.yml up -d --build
Invoke-RestMethod http://localhost:8001/internal/v1/health
python ai-service/scripts/benchmark_ocr_http.py case/MCQ case/Subjective/20.png --expected-backend paddleocr --save-responses --label reproduce
python ai-service/scripts/benchmark_ocr_http.py case/MCQ/2.jpg case/MCQ/6.png case/Subjective/20.png --expected-backend paddleocr --repeat 3 --concurrency 2 --save-responses --label concurrent
```

只验证本地业务、不允许任何外部文本或图片模型调用时：

```powershell
docker compose --env-file ai-service/.env -f docker-compose.yml -f docker-compose.paddleocr.yml -f docker-compose.ocr-only.yml up -d
python ai-service/scripts/verify_local_import.py case/MCQ/2.jpg --local-only --analysis-wait 30
```

后一个命令会新增一条业务题目，解析应因模型禁用而明确失败；使用少量样图。恢复正常能力时移除 `ocr-only` 覆盖重新 up。外部图片解析需要相应数据外发授权，原 API Key 仍只来自本机服务端配置。

访问工作台 <http://localhost:3000>，Go <http://localhost:8080/health>，AI health <http://localhost:8001/internal/v1/health>。正常停止不会删除卷；不要运行会删除数据的 down -v。

## 验证与证据

- Python 离线回归 50/50；Go test/vet 全部通过；前端 5 套件 / 8 测试通过，三个 Docker 镜像构建通过。
- AGENTS.md 与 CLAUDE.md 已校正为已有三端 MVP；取消流水账要求，稳定结论按需归位后删除根目录旧协作日志，失效引用清理完毕；保留历史远程报告与原始题图。
- 最终全量：`logs/ocr-benchmark-20261026T073540Z-f0ce2e.json`。
- 冷请求：`logs/ocr-benchmark-20261026T073520Z-5366bb.json`；顺序重复：`...073712Z-382426.json`；并发：`...073723Z-5a5e0a.json`；失败边界：`...073734Z-501c51.json`。
- 中间模型对照：`...072035Z-f3c168.json`、`...072616Z-a5b472.json`、`...072931Z-354233.json`、`...073224Z-6a48f0.json`；均保留，未只选最快单次。
- 原始全文与 textBlocks：`case/.results/<runId>/`；逐图检查图与三张浏览器证明截图：`case/.results/inspection/`。
- `logs/paddle-default-download.log`、`paddle-cache-before.txt` / `paddle-cache-after.txt`、`paddle-resource-summary.json`，以及 `paddle-browser-go.log` / `paddle-go-acceptance.log` 记录初始化、资源和跨服务 trace。证据目录均已忽略，不包含在可提交报告中。

配置 API 依据：[PaddleOCR 3.3.2 官方接口与模型说明](https://github.com/PaddlePaddle/PaddleOCR/blob/v3.3.2/docs/version3.x/pipeline_usage/OCR.en.md)。官方基准没有当作本机测试成绩。
