# agent.md

本文件为 code agent 在本项目中提供操作指南。

## 项目概述

这是一个 **Cloudflare Workers** 项目，支持两种部署方式：
- **Cloudflare Workers**（生产环境）：`workers/index.js`

项目提供股票交易相关的静态 HTML 页面，并将 API 请求代理到后端 `duanxianxia.cn`。

## 网站定位与风格

**核心定位**：程序员上班时查看股票信息的工具，**表面伪装成技术文档/工作台**，避免被他人一眼看出是股票网站

### 🚫 UI 文字暴露规则（两档）

按“是否会被无操作看到”分两档，不再一刀切禁用。

**第一档：任何位置都禁止**

| 禁止字 | 原因 |
|--------|------|
| 股 / 股票 | 直接暴露股票属性 |
| 交易 | 暴露交易属性 |
| 盯盘 | 明显交易术语 |
| 选股 | 暴露选股行为 |
| 两融 | 融资融券术语 |
| 龙虎 | 龙虎榜术语 |
| 盘前 / 盘中 / 尾盘 / 盘后 | 交易时段术语 |

**第二档：仅限“交互后才可见”的位置（涨停 / 跌停 / 复盘 / 竞价 / 连板 属此档）**

- 允许出现：`#toolPanel` 工具集菜单、`layer` 弹窗标题与内容、时间轴 popover、快捷键帮助，以及需点击或下钻才能进入的页面（`qxlive.html`、`yidong.html` 等）。
- 禁止出现：打开首页、不做任何操作就能看到的文本——顶栏与品牌区、`hero-card`、`panel` 的标题与说明、时间轴列头与节点标签、页脚。
- 判定标准：**直接打开 `index.html`、不做任何操作就能看到即违规**；收进菜单/弹窗/popover 后展示，视为合规。
- 其他页面（`qxlive.html`、`yidong.html` 等下钻页）不受此限，打开即显示第二档字样属正常。

**替代原则**：默认视图用工作台语境，如“归档”替代“复盘”、“日志”替代“盯盘”、“早上/中午/下午/晚上”替代“盘前/盘中/尾盘/盘后”。

修改 UI 文字后必须验证两条：
1. 首屏可见文本（`index.html` 的 `.topbar`、`.hero-card`、`.panel` 标题与说明、`.timeline-head`、`.timeline-label`）对第二档字样零命中；
2. 第一档字样全站零命中。

第二档字样若新增，必须同时确认它落在允许位置内（菜单 / 弹窗 / popover / 下钻页），否则改文案或下沉到交互层。

## 命令

```bash
# Cloudflare Workers 开发（默认）
npm run dev      # 启动 wrangler 开发服务器（单端口 8787，含全部催化推演功能；后台自动检查钉钉同步，6 小时节流，失败只告警）
npm run deploy   # 部署到 Cloudflare Workers（单端口/域名）
npm run sync:dingtalk -- --days 7  # 手动同步钉钉群消息落库（本机 dws CLI，幂等；不受启动节流限制）

```

> 本机直连 `*.workers.dev` 会被解析到不可达的 IP，验证线上接口前先设代理：
> `$env:HTTP_PROXY="http://127.0.0.1:10999"; $env:HTTPS_PROXY="http://127.0.0.1:10999"`
> （仅在当前 PowerShell 会话生效；浏览器访问线上站点不受影响）

> 本地 LLM 请求一律经 `scripts/wrangler-dev.mjs` 的桥接服务（仅监听 `127.0.0.1`）转发：`LLM_CHAIN` 每个通道一个桥，`.dev.vars` 的 `LLM_DEV_PROXY` 列出的通道走 `HTTP(S)_PROXY`，其余显式直连（workerd 不读代理环境变量，且代理客户端全局/TUN 接管会让长连接报 `Network connection lost.`）。启动时逐通道打印桥地址与模式；`LLM_DEV_BRIDGE=0` 关闭桥接，`--var LLM_<ID>_BASE:<真实地址>` 可单通道跳过。

## 架构

### 入口文件
- **`workers/index.js`**: Cloudflare Workers 请求处理器 — 将 `/api/*` 请求代理到 `duanxianxia.cn` 后端，包含 30 分钟缓存

### 静态资源
- **`workers/stock/`**: 用于 Cloudflare Workers 部署的 HTML 和 JS 文件

### 路由逻辑（workers/index.js）
- `/message` → 返回 "Hello, World!"
- `/random` 或 `/uuid` → 返回随机 UUID（可设置调试器断点）
- `/api/db/*` → MySQL 只读接口（见下），命中后不进入代理
- `/api/*` → 代理到 `https://duanxianxia.cn/api/*`，使用 30 分钟缓存
- 其他路由 → 404

### MySQL 只读接口（workers/db.js）

连接优先级：`env.HYPERDRIVE` 绑定 > `env.DB_*` 直连参数。

| 接口 | 说明 |
|------|------|
| `GET /api/db/health` | 连通性自检，返回 `VERSION()` / `DATABASE()` / 服务器时间 |
| `GET /api/db/tables` | 列出库中可读表；设了 `DB_TABLES` 时只返回白名单内的表 |
| `GET /api/db/table/:name` | 读表数据，支持 `limit`（≤500，默认 50）/ `offset` / `order` / `dir` / `fields` |
| `GET /api/kline/:code` | 个股日线（默认 120 根），支持 `days`（10-300）/ `adjust`（raw 或 hfq）；仅 index 页「600127 量价」按钮使用，未全站铺开 |
| `GET /api/intraday/amount` | 分时量能（默认 `code=sh000001`），返回当日累计成交额与上一交易日全天成交额；供 `/amount` 页面使用 |
| `GET /api/intraday/stock/:code` | 指定代码的分时走势，含 09:15-09:25 集合竞价虚拟撮合点；`?days=2-5` 连续多日分时（走 push2his，无竞价段，响应 `days` 回填逐日昨收）；供走势详情弹窗使用 |
| `GET /api/suggest?q=` | 标的检索（拼音首字母/全拼/中文/代码前缀），数据源东财 suggest，仅返回 A 股；供走势弹窗按名称首字母选标的 |

启用方式：

```bash
# 1. 创建 Hyperdrive（把连接串换成真实值）
npx wrangler hyperdrive create stock-mysql --connection-string="mysql://user:pass@host:3306/db"

# 2. 把返回的 id 填到 wrangler.jsonc 的 hyperdrive 段（已预留注释模板）

# 3. 本地配置：执行 npm run setup 从 .dev.vars.enc 解密还原 .dev.vars
#    普通 Worker 配置统一在 wrangler.jsonc；运行 npm run config:check 检查
npm run dev
```

安全约束：只允许 GET；表名/列名做标识符校验且必须是库中存在的；`DB_TABLES` 白名单可选但建议开启；不支持任意 SQL 透传。

### 日线表 daily_bar 与后台补全（workers/backfill.js）

- 辨识度候选池 `/api/feat/candidates` 的 20日收益 / 独立性等 K 线因子**只读 `daily_bar` 表**，不在请求里同步现拉。表内只有约 40 只催化/补拉标的 + 8 个指数，候选池票几乎都不在表里。
- 读完表后把缺口交给 `backfill.js` 在 `ctx.waitUntil` 里后台补全，响应不阻塞：**缺失**（无数据或不足 81 根）→ 全量拉取落表；**过期**（最新日 < 表内最晚日）→ 只补尾部分（含最新日重写，刷新盘中变动）。成功后冷却 10 分钟，失败 30 秒后可重试；并发 6、总预算 25 秒。
- 待补全时响应 `pending > 0`、`Cache-Control` 缩到 15s 且**不走 stale 复用**，补全完成后下一次请求立即重算出值。前端显示 `--` 即表示正在补全。
- 独立性按标的最后日期对齐基准（`factors.independence`），基准过期覆盖不到时返回 `null`，不会用错位的两段相减。
- 写入口径必须与读一致：指数落表 code 是 `indexDbCode()` → `idx_sh000300`（2026-11-25 修了 cron 写成 `000300` 导致指数停在 10-16 的 bug）。
- 本机 wrangler（workerd）到 `push2his` 常被 `Network connection lost` 断连，node 直连正常；本地验证补全链路可在 `.tmp` 下用 node 脚本直接调 `runBarFill(env, missing, stale)`，`env` 用 `DB_*`。

### 催化推演 · AI 多阶分析（现状 2026-12-02）

设计与实施顺序见根目录《催化推演-联网情绪分析-设计.md》。当前是**固定 Pipeline + 阶段内 ReAct 式工具循环**，不是完整 ReAct Agent；三个 layer 在同一次最终 JSON 中生成，尚未拆成四阶段推理。

1. **预取情绪包**（`tools.mjs prefetchSentiment`，并行、失败不阻塞）：hot_stock 四源聚合 + 涨停原因/板块涨幅聚合，拼成 hotText/topicsText 注入主 LLM user。
2. **主推演**：`chatWithTools` 按 OpenAI 兼容 tools 协议循环；首轮 `tool_choice=auto`，不强制调用工具。`TOOLS_MAX_ROUNDS` 默认 2（运行时限制 1–8），达到上限后收走 tools 并强制最终 JSON。单次 LLM 请求默认 300s；任务总超时默认关闭（`ANALYSIS_TASK_TIMEOUT=0`），请求超时不在同一通道原地重试。输出含三层 layers、sentiment、mentionedStocks、falsifier、confidence。
3. **确定性核验**：提及个股还原/消歧 → 板块匹配 → 成分股与资金确认；之后可选知乎舆情增强。真实候选标的目前不会回灌主模型复核。
4. **Trace 与质量基线**：`trace.mjs` 记录阶段、LLM 通道/轮次/用量、工具脱敏参数与结果摘要；成功结果含 `trace`，异步任务含 `progress.trace`。固定事件集与客观指标见 `tests/fixtures/analysis-baseline.json`、`workers/analyze/quality.mjs`，运行 `npm test` / `npm run eval:analysis -- <results.json>`。
5. **分析缓存与任务复用**：异步提交接口在非 `refresh` 时依次复用 `catalyst_analysis_cache`、同事件 queued/running 任务、最近一次 done 任务结果；只有显式“重新分析”才取消旧任务并重跑。后台任务抢占成功后也会再查一次缓存，避免并发提交导致重复 LLM 调用。任务总超时由 `ANALYSIS_TASK_TIMEOUT` 控制，默认 `0`（关闭，不因累计耗时终止任务）；需要时可设为 180–1800 秒。单次 LLM 请求仍默认 300s，超时会中断请求并保存失败 Trace；最近 3 次超时请求的脱敏可复现报文保存在 `progress.llmFailures`，失败任务详情支持展开和复制。

工具（`workers/analyze/tools.mjs`）：get_hot_stocks（hot_stock 多源聚合，5min 缓存）、get_stock_heat（人气排名+涨跌幅+连板/炸板）、get_hot_topics（涨停原因计数+概念板块涨幅榜）、search_web（知乎开放平台 global_search 全网搜索，10min 缓存）。`activeTools` 只在 provider 真实可用且配置密钥时暴露 `search_web`；知乎 provider 优先使用 `SEARCH_API_KEY`，未设置时复用 `ZHIHU_ACCESS_SECRET`。硬性纪律：sentiment 无数据时整块 null 禁止编造；网络情绪只调整 confidence 与提示风险，禁止改变 layers 方向（templates.mjs 约束 7）。

**来源角标**：数据支撑结论使用 `[H]`（人气榜）、`[T]`（题材热度）、`[P]`（标的热度）、`[W编号]`（网络检索）。`index.mjs` 收集 ref→label 为 `sourceLegend`，卡片和弹窗渲染图例。质量脚本会校验角标是否存在，但生产硬门槛尚待实施。

**模型优先级链**：服务端默认链在 `wrangler.jsonc` 的 `LLM_CHAIN`（当前 `openrouter,groq,moma`；本地 `.dev.vars` 覆盖为 `moma,openrouter,groq`，见「配置」节的本地覆盖模式），密钥在 `.dev.vars` / Cloudflare secrets；每个通道的 `LLM_<ID>_BASE / _KEY_ENV / _MODELS` 三项必须齐全。`normalizeProviders(env, browser)` 支持浏览器条目优先、服务端链兜底。

### 消息路由与类型识别：一次 LLM triage（2026-12-14）

`runPipeline` 第 0 步 `step('route')` 用 `route.mjs` 的 `routeAndClassify` **一次 LLM 调用同时产出路由与消息类型**（原先 route、msgtype 各调一次，冗余已合并），结果随响应 `data.route` / `data.messageType` 返回。

- 消息类型八类（`msgtype.mjs` 只留定义与归一化，不再单独发请求）：宏观策略 / 复盘 / 主题观点 / 资讯汇总 / 政策 / 文件图片分享 / 其他[券商研报、快报、公司调研、交流纪要]。LLM 失败或输出非法时类型回落「其他」、路由回落规则路径（`source: 'rules-fallback'`），不阻断分析；其余七类走六段式路径。
- 路由顺序固定：Step1 政策锚点（会议 / 规划 / 专有提法 / 量级信号 / 部委主体五类结构，命中 ≥ `MIN_ANCHOR_CLASSES`=2 才算存在锚点）→ Step2 行业主题写入 `theme` → Step3 公司与评级/盈利预测共现写入 `recommendation` → Step4 `transmission_chain` → Step5 按层级定 `primary_type` 并输出多标签。
- 层级优先级 L1 政策 > L2 行业 > L3 公司 > L4 观点；标签白名单 `ROUTE_LABELS`（`L1_产业政策` / `L1_宏观政策` / `L2_行业主题` / `L3_公司动态` / `L4_研报推荐` / `L4_主题观点`），非法标签直接丢弃、不会成为主类型。
- 硬规则在 `enforceRoute` 里执行，LLM 与规则两条路径都要过：`policy_anchor` 非空 → 主类型必须为 L1，模型给的主题/观点主类型降为 `secondary_types`；模型漏报锚点时由规则扫描兜底（必检字段）；主类型被改写扣 0.2 置信度，模型主类型是非法标签时置信度封顶 0.5。
- `policy_weight` 由命中的锚点类权重确定性汇总（会议 .3 / 规划 .25 / 提法 .2 / 量级 .15 / 部委 .15，上限 1）；`route_note` 始终输出主类型判定依据。
- 置信度 < `REVIEW_THRESHOLD`=0.7 → `needs_review=true`、`persistable=false`；写缓存时经 `cachePayload` 只留 `pending_review` 标记、`review_reason`、`policy_anchor` 与 `route_note`，**判定结果（primary_type / secondary_types）不落库**。响应里仍返回完整 `route`。没有独立复核队列表，人工复核靠该标记。
- 外部主题词表只能补 `theme`（`routeMessage(input, { themeLexicon })`），词表再大也不改变层级——判定靠顺序与层级，不靠堆关键词。
- 回归：`npm run route:regression`（规则路径 5 条断言；`--live` 走真实 LLM 并同时打印消息类型；`--sample-db 20` 从 `dingtalk_message` 抽含锚点历史消息统计保留率；`--sample file.json` 用本地样本）。远程库单行回传约 150ms，抽样窗口固定 300 行。

### 宏观策略分支（2026-12-11）

识别为**宏观策略**时走 `workers/analyze/macro.mjs` 的七步分支：说事实（必须联网交叉验证并记录网页链接）→ 预期差 → 传导链 → 资产映射 → 定价与拥挤 → 可持续性 → 结论与动作。每步是一次独立的 `chatWithTools` 调用（带工具，轮次上限 `MACRO_TOOLS_MAX_ROUNDS` 默认 4、限制 1–8），**每轮 LLM 调用固定 10 分钟超时**（`MACRO_STEP_TIMEOUT_MS`，经 `chatOnce` 的 `options.timeoutMs` 覆盖全局 `LLM_TIMEOUT`），任务总超时保持 `ANALYSIS_TASK_TIMEOUT=0` 关闭以允许多轮。后一步会带上前面步骤的结论 JSON。

- **断点续跑**：每完成一步经 `ctx.onCheckpoint` 把已完成步骤写入 `progress.checkpoint`；任务被掐断后重投时 `runPipeline` 传 `resume`，已完成步骤直接复用、不再调 LLM。
- **总分由代码确定性汇总**（预期差 30 / 传导 20 / 映射 20 / 定价 15 / 可持续 15），各维按上限截断，模型自报的总分不采信；级别：80+ 强信号、65-79 中等、50-64 弱、<50 噪声。
- **钉钉模板**由 `renderMacroReport` 按用户给定的九段结构纯代码渲染（`macroCard` 同时写入 `card`，`/api/push` 直接复用），不依赖模型排版。模板原文含「股市 / A股 / 债市」等字样，属用户指定的推送文案，仅出现在分析面板与钉钉推送里，不进首屏。
- 前端 `renderMacroDetail` 直接展示模板全文；响应里 `macro` 字段承载结构化结果，`coreTargets/boards/candidates` 为空数组。

### 长任务不被误杀：心跳 + 重投重抢（2026-12-14）

- **心跳**：`queue.mjs` 每 `HEARTBEAT_MS`=30s 调 `taskstore.touchTask` 只刷 `updated_at`。`sweepStale` 判死只看 `updated_at`，没有心跳时长 LLM 调用（宏观单步可达 10 分钟）会被「30 分钟未更新」误杀。
- **重投重抢**：Queue consumer 单次调用有 15 分钟墙钟上限，被平台掐断后消息会重投；此时任务已是 `running`，`runTask` 用 `reclaimRunningTask` 重新抢占（投递即说明上一次调用已结束），并用 `Object.assign(progress, task.progress)` 保留已有步骤与 checkpoint。
- **进度写入不丢事件**：写库期间新事件进 `pendingPersist`，写完补一次节流写入。

### LLM 错误分类与任务重投（2026-12-14）

**语义码**（`llm.mjs` 的 `httpErrorCode` + `chatOnce` 的 catch 兜底）：

| 情况 | 码 | 同通道原地重试 |
|------|----|------|
| 429 / 413 / 400 / 422 | `LLM_RATE_LIMITED` / `LLM_REQUEST_TOO_LARGE` / `LLM_TOOLS_UNSUPPORTED` / `LLM_BAD_REQUEST` | 否，直接切下一通道 |
| 401 / 403 | `LLM_AUTH` | 否 |
| 5xx（含 Cloudflare 524）与 408 | `LLM_UPSTREAM` | 否（524 约 100s 才返回，重发只是白等） |
| 连接被断、响应体解析失败 | `LLM_NETWORK` | 否 |
| 请求超时 | `LLM_TIMEOUT` | 否 |
| finish=length / 非法 JSON | `LLM_OUTPUT_TRUNCATED` | 否 |

归入 `SWITCH_CHANNEL_CODES` 的错误一律切下一通道；任务级可重试集合是 `RETRYABLE_TASK_CODES`（`LLM_UPSTREAM` / `LLM_NETWORK` / `LLM_TIMEOUT` / `LLM_RATE_LIMITED` / `LLM_RATE_LIMIT_SKIP`），预算超限、请求非法、输出截断重试无意义不重投。

**任务重投**（`queue.mjs`）：全通道失败且错误码可重试时**不落 failed**，而是

1. 往任务行的 `progress.retries` 追加一条记录（`appendTaskRetry`：`attempt / at / errorCode / error / detail / delaySeconds / nextRunAt`）——**每次重投一条**，随 `setTaskStatus` 一起落 `catalyst_analysis_task`，不另建表；`detail` 只留最后一次失败的 stage/model/endpoint/code 摘要，完整报文仍在 `catalyst_llm_log`；
2. 任务置回 `queued`（保留 progress、checkpoint 与重投记录）并 `queue.send(id, { delaySeconds })` 延迟重投，宏观步骤从断点续跑；
3. 次数上限 `TASK_MAX_RETRIES`（默认 3，0 关闭），退避 60s / 120s / 240s… 上限 15 分钟；已重投次数取 `progress.retries.length`，到上限即不再重投。

取消（`TASK_CANCELLED`）、任务级超时、输出截断等仍直接落 `failed`。没有 Queue 绑定（本地 `waitUntil` 路径）无法延迟重投，按失败落库。

### 今日进度 · 量能图

原来内嵌的 `https://www.duanxianxia.cn/web/amount` 依赖腾讯分时接口 `web.ifzq.gtimg.cn`，该接口现在返回 501 + WAF 跳转页，导致图表空白。现改为内嵌同源的 `/amount`（`workers/stock/amount.html`），数据走 `GET /api/intraday/amount`，由 Worker 代理东方财富分时接口（`push2.eastmoney.com`），并带一次重试。

**口径：沪深两市合计**（`1.000001` 上证 + `0.399001` 深证，按分钟对齐求和）。单市口径会少掉一半左右（上证 2026-10-27 全天仅 6427 亿，而两市合计 14609 亿），曾因此被用户指出数据不对。

图上是两市当日累计成交额曲线，虚线是上一交易日全天成交额（两市之和）；顶部三个数字为今日累计 / 昨日全天 / 按当前进度折算的预测值。


### duanxianxia token 动态获取（2026-12-09）

duanxianxia 的 token 是 JWT，签发后 **3 天过期**，且每次登录生成的字符串都不同。**不落任何静态 token 变量**（`DXX_TOKEN` 已从配置中移除），统一在运行时经 `workers/fetch/dxx-auth.js` 动态获取：

- `getDxxToken(env)`：进程内缓存未过期的直接用（Worker 实例存活期内通常只登录一次），否则用 `DXX_USERNAME` / `DXX_PASSWORD` 调 `POST https://api.duanxianxia.com/req/login`（表单 `username` / `password`，响应 `data.access_token`）登录；并发调用共享同一次登录。未配凭证时返回 ''，调用方按无 token 降级。
- `verifyOpsAuth(request, env)`：运维接口（`/api/sector-share/refresh`、`/api/report/push`）鉴权。Bearer 必须是未过期的 duanxianxia JWT，交上游 `GET api.duanxianxia.com/req/getUserInfo` 校验（篡改 / 缺失返 401），且返回的 `uid` 等于本系统账号的 `sub`，通过后缓存 10 分钟。**token 每次登录都不同，只能交上游校验，不能字符串比对。**
- 凭证只放 `.dev.vars`（线上 `wrangler secret`）：`DXX_USERNAME` 与 `DXX_PASSWORD` 都按密钥分类，`npm run deploy` 会自动推送；口令不写进版本控制文件。改了 `.dev.vars` 后提交前执行 `npm run vars:seal`。
- 单测：`tests/dxx-auth.test.mjs`。

### 收盘日报 · 钉钉推送（现状 2026-12-08）

设计见根目录《收盘日报-钉钉推送-设计.md》。每个交易日 18:10（北京）自动生成并推钉钉，19:10 兜底；**定位是当日事实汇总 + 验证清单，不做涨跌预测**。

- **模块**：`workers/report/`（`collect` 并行取数与交易日判定 → `build` 纯函数组装 → `persistence` 规则层持续性指标 → `outlook` LLM 归纳与确定性核验 → `render` 钉钉 markdown → `index` 编排与 HTTP → `store` 三张表），`workers/fetch/lhb.js` 龙虎榜取数，`push.js` 抽出共用的 `sendDingTalk`。
- **段落顺序**：今日市场快照 → 指数 → 涨跌 → 板块 → 人气榜 → 龙虎榜（热门股席位 / 其余净买）→ 明日看点 → 今日分析。
- **今日市场快照**：与 `market.html` 同一接口 `duanxianxia.cn/api/getLiveByStrong`（11 个指标取序列最后一点、板块强度 TOP8、主力流入 TOP5）+ 首位板块标的 `getWebKaipanStock`（返回 HTML 表格行，按列解析）。该接口有日限额（403），失败只降级不重试；快照随日报落库，19:10 不重复请求。其涨停数 / 封板率与东财涨停池口径不同，日报两处各自标注来源、不互相校正。
- **龙虎榜**：东财 datacenter `RPT_DAILYBILLBOARD_DETAILSNEW`（个股榜）与 `RPT_BILLBOARD_DAILYDETAILSBUY/SELL`（席位榜），按 `TRADE_DATE` 过滤、`pageSize=500` 分页。东财的 `EXPLAIN`「成功率」与 `D1/D5/D10` 上榜后涨幅属统计性预测字段，只存库不展示。同票多上榜理由去重保留净买额绝对值最大的一条；连续三日榜金额为三日累计，不与单日榜混排。**热门股** = `hot_stock` 四源任一在榜 ∪ 当日涨停池 ∪ 炸板池，热度分 = 来源数 + 连板加成（≥2 板 +1）。
- **明日看点（LLM）**：输入只有规则层指标与日报摘要（不联网、不调工具），走 `chatJson` 通道链，报文落 `catalyst_llm_log`（`stage=report_outlook`）。输出每条带 `structure`（延续/分化/减弱/待观察）+ 明日验证条件 + 证伪条件；代码核验禁词、主题与观察对象必须在输入内、证据数字必须能在输入中找到（完整数值集合比对，不能用子串匹配），违规重写一次仍不过则丢弃；有效条目 <2 用规则版兜底，日报不因 LLM 失败而不发。思考型模型的 reasoning 计入输出额度，`maxTokens` 需给到 8192。
- **表**：`daily_report`（每交易日一行，payload 含 report / outlook / indicators，`pushed_at` 记录推送状态）、`lhb_billboard`、`lhb_seat`（当日全量明细，upsert 幂等）。`DB_TABLES` 若收紧白名单需加入这三张。
- **接口**：`GET /api/report?date=`（只读）、`POST /api/report/push?date=&force=1&push=0`（登录 token 鉴权，运维手动生成 / 重推）。
- **本地验证的坑**：① `push2his` 忽略 `lmt`、`beg=0` 返回全历史，取近几根必须先取够再 `slice(-N)`，交易日判定要在末尾若干根里找目标日期（兼容当日 cron 与手动回补历史日）；② 本机 node 连 `push2` 的 `clist` 接口会被断连（涨跌家数、板块列表），`ulist.np/get` 正常——已做回退：涨跌家数用今日市场快照的 SZ/XD、逐标的涨幅用 `ulist` 按代码补、板块占比无快照时回退当日板块成交额；线上无此问题；③ duanxianxia 接口偶发返回空，需重试；④ 本机 MySQL 为自签证书，`catalyst_llm_log` 写入会报 `self-signed certificate`，仅影响本地日志落库。
- **涨跌家数与 clist pz 截断（2026-12-09）**：东财 `clist` 已把单页 `pz` 截断到 100（实测 `pz=6000` 时 `total=5935` 只回涨幅降序头部 100 条），`fetchAllAChanges` 一次拉全不再可行——不完整时整体返回 `ok:false` 且 `chg` 置空，严禁拿头部 100 条当全市场（曾产出「上涨 100/下跌 0」且污染「昨日涨停今日表现」）。回退链：clist 完整 → `fetchMarketBreadth()`（指数快照 `ulist.np/get` 带 `f104/f105/f106`，沪深两市场合计、不含北交所）→ duanxianxia 快照 SZ/XD。另：collect 里 `readSectorShare` 抛异常不能阻断 `liveSectorFallback`，各自接错。`analyze/mapping.mjs` 的 `fetchMainFlow`（`pz=6000`）同样被截断，只拿到主力净流入头部 100 条，催化推演的板块资金确认偏多头侧，待后续改造（按板块 `fs=b:BKxxx&fid=f62` 查）。
- **单测**：`tests/report.test.mjs`（组装 / 持续性指标 / 渲染 / 补发重建 / 核验），`npm test` 运行。

### 分时 / 日线窗口（含集合竞价）

`workers/stock/index.html` 的走势详情 layer 弹窗入口：资料归档 →「日线回看」（默认日线 tab）；候选池 / AI 分析里的个股代码链接也会打开弹窗（默认分时 tab）。同一弹窗复用：输入支持 6 位代码或名称首字母/中文（走 `GET /api/suggest`，回车取首个匹配、输入时下拉候选；默认 `002242`，用 localStorage 记住上次代码与视图），在「分时·竞价」「5日分时」「日线」三个 tab 间切换，交易时段每 30 秒刷新一次。第二档字样只放在弹窗与支线 popover 内（均为交互后可见位置），运行指标面板不再保留按钮。

- **分时**：`GET /api/intraday/stock/:code`，上游是东方财富 `trends2/get`，**必须带 `iscr=1`**，否则只有 09:30 之后的连续竞价。带上后 09:15-09:25 共 11 个竞价虚拟撮合点（成交量为 0、均价锚在昨收），09:26 那一点带 9:25 的撮合成交量，09:27-09:30 是无成交占位点，09:31 起进入连续竞价。接口按时间给点打 `auction` 标记并返回 `auctionEnd`，前端据此画竞价区背景、在竞价段断开均价线，竞价点的 tooltip 不显示成交量。
- **5日分时**：`GET /api/intraday/stock/:code?days=5`（days 1-5，默认 1）。ndays>1 必须走 `push2his` 域名（push2 无论 ndays 都只回当日）；上游多日不含竞价段（含当日），每天 09:30-15:00 首尾相接；响应 `days` 字段用日线收盘回填逐日昨收，前端据此按日着色成交量、画日界虚线。
- **日线**：`GET /api/kline/:code?days=120&adjust=raw`，ECharts 蜡烛图 + 成交量 + MA5/MA10；MySQL 无该代码时回退东方财富日线，回退响应同样带 `latest`。

默认用 `raw` 口径：排查发现 `hfq` 在 2026-10-19、2026-10-21 两天的复权比例异常（常态约 5.732，这两天为 4.215 / 3.876），`raw` 序列连续。这两天的成交量也比前后低两个数量级，属数据源自身的待修问题。

前置条件与限制（按官方文档校对于 2026-10）：

- Hyperdrive 只能连**公网 IP**（错误 2009）；本机/内网库需走 Workers VPC 或 Tunnel + Access。
- Hyperdrive **强制对源库使用 TLS**（错误 2012）；MySQL 支持 REQUIRED / VERIFY_CA / VERIFY_IDENTITY，不支持 DISABLED。
- `mysql2` 需 ≥ 3.13.0，且必须 `disableEval: true`（Workers 无 eval，结果超过 100 列时 mysql2 会走 eval 解析）。
- 源库侧连接数：每个 Hyperdrive 配置约 20（Free）/ 100（Paid），池最小 5；Worker 到 Hyperdrive 的并发连接不设限。
- 查询缓存默认开启：`max_age` 60s、`stale_while_revalidate` 15s，最长可调到 1h。
- 本地开发：实测 wrangler 4.20.5 在未配 `localConnectionString` 时 `wrangler dev` 会直接报错退出；需设环境变量 `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE`（wrangler 4.170.0 使用此前缀），或在 `wrangler.jsonc` 的 hyperdrive 段补 `localConnectionString`。报错文案写 "Postgres" 是 wrangler 的通用模板，本项目用 `mysql://` 即可（miniflare 同时支持 postgres 与 mysql），不必装 Postgres。该变量由 wrangler 进程从 shell / `.env` 读取，写进 `.dev.vars` 无效。`npm run dev` / `npm start` 已改为 `scripts/wrangler-dev.mjs`，它从 `.dev.vars` 的 `MYSQL_*`（或 `DB_*`）自动拼连接串注入，无需手工设置、也不会把口令写进受版本控制的文件；直接跑 `npx wrangler dev` 仍需自己设变量。本机 `curl 127.0.0.1:8787` 需加 `--noproxy '*'`，否则请求会被系统代理拦走。`wrangler dev --remote` 不使用它。
- 直连回退（`DB_*`）仅供本地调试，当前**不校验证书**；生产请走 Hyperdrive。

## 配置

- **统一配置入口**：普通 Worker 配置只在 `wrangler.jsonc`；密钥与本机参数只在 `.dev.vars`。`scripts/config.mjs` 供本地脚本使用，优先级：进程环境变量 > `.dev.vars` > `wrangler.jsonc` > 默认值。发布流程为 `npm run config:check` → `npm run deploy`，部署命令会自动推送密钥。详见 README。
- **本地覆盖模式**：同一普通配置键允许同时出现在 `.dev.vars` 与 `wrangler.jsonc`（本地/线上差异化），本地 `wrangler dev` 与 node 脚本取 `.dev.vars` 值，线上 deploy 取 `wrangler.jsonc` 值；密钥键不允许共存。当前用例：`LLM_CHAIN` 本地 `moma,openrouter,groq`、线上 `openrouter,groq,moma`。
- **`wrangler.jsonc`**: Cloudflare Workers 配置 — 使用 `workers/index.js` 作为入口，静态资源来自 `workers/stock/`，启用 Node.js 兼容性。核心展示功能纯 fetch 东财、部署即用；`hyperdrive` id 换账号时需改。

## 代码规范

### JavaScript
- **不使用 `var`**，优先使用 `let` 和 `const`
- **优先使用 jQuery 选择元素**，如 `$('#id')`、$('.class')` 而非 `document.querySelector`
