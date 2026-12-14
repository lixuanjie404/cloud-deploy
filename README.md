# cloud-deploy

基于 Cloudflare Workers 的 A 股行情与催化推演工作台：行情数据接口、事件驱动的多阶 AI 分析、标的映射与钉钉推送，单 Worker 部署（前端静态资源 + API + 定时任务）。

## 功能

- **行情接口**：日 K 线、分时量能、辨识度因子，只读；数据源东方财富
- **催化推演**：事件源（钉钉群消息从库 / 新华财经实时）→ 固定分析流水线（阶段内支持 ReAct 式工具循环）→ 板块匹配 → 成分股 + 资金确认 → 卡片渲染
- **质量与可观测性**：固定事件基线、客观质量指标、脱敏调用 Trace；结果含 `trace`，异步任务进度含 `progress.trace`
- **公司识别**：文中提及个股经东财名称搜索确定性还原（简称/拼音缩写 → 官方名称 + 代码），多候选简称附 F10 主营简介做语境消歧，不信任 LLM 记忆代码
- **定时落表**：Cron 每交易日收盘后增量写入日 K（`daily_bar`）；每小时聚合东财/同花顺/雪球/淘股吧热门人气股写入 `hot_stock`（辨识度候选池读表）；AI 分析命中标的后异步补拉日 K 入库
- **钉钉推送**：分析结果经群机器人 Webhook 推送（加签或关键词模式）

## 快速开始（本地）

依赖：Node.js、MySQL（可选）。

1. 拉取项目：
   ```bash
   git clone <仓库地址> cloud-deploy
   cd cloud-deploy
   npm install
   ```

2. 恢复本地密钥。执行 `npm run setup`，从 `.dev.vars.enc` 解密还原项目内 `.dev.vars`：
   - `.dev.vars` 只放密钥和本机参数，已被 `.gitignore` 忽略。
   - 普通 Worker 配置（模型、通道、开关、超时等）统一放在 `wrangler.jsonc`，不要在 `.dev.vars` 重复维护。
   - 解密口令走环境变量 `DEV_VARS_KEY` 或交互输入。

3. 检查配置：
   ```bash
   npm run config:check
   ```
   检查重复配置、密钥变量名、通道密钥、废弃配置项和 `.dev.vars.enc` 同步状态；不打印任何密钥值。

   **防止忘记同步**：仓库内 `scripts/hooks/pre-commit` 会比对 `.dev.vars` 与 `.dev.vars.enc` 的哈希（无需口令），不一致就拦住提交。新机器只需一次性启用：
   ```bash
   npm run hooks:install
   ```
   改了 `.dev.vars` 后，提交前执行 `npm run vars:seal` 更新加密备份。

4. 启动：
   ```bash
   npm run dev              # 本地站点 http://127.0.0.1:8787
   ```
   `npm run dev` 会自动从 `.dev.vars` 的 MySQL 参数拼出 Hyperdrive 本地连接串，无需手填。本地 LLM 请求一律经启动器的桥接服务（仅监听 `127.0.0.1`）转发：`LLM_CHAIN` 里每个通道一个桥，`.dev.vars` 的 `LLM_DEV_PROXY`（如 `groq,openrouter`）列出的通道走 `HTTP_PROXY` / `HTTPS_PROXY`，其余通道显式直连；启动时会逐通道打印桥地址与模式。`LLM_DEV_BRIDGE=0` 可关闭桥接回到 workerd 直连，生产部署不受影响。

   启动时还会在后台检查钉钉同步：距上次成功同步 6 小时内跳过，否则异步拉取最近 1 天消息；失败只告警、不阻断启动，日志见 `.tmp/sync-dingtalk.log`。该行为只在本地 `dev` / `start` 生效，不影响部署与线上 Worker。

5. 同步钉钉群消息到数据库（可选）：
   ```bash
   npm run sync:dingtalk             # 同步最近 1 天
   npm run sync:dingtalk -- --days 7 # 同步最近 7 天
   ```
   按 `message_id` 去重、幂等，数据落 `dingtalk_message` 表。依赖本机 `dws` CLI（钉钉 OAuth），只能在本机运行；如需定时同步，用本机计划任务/cron 周期调用。手动命令不受启动节流限制，可随时强制同步。

   > 在受限环境（如 CodeBuddy 沙箱）中运行时，dws 访问用户主目录 `.dws`（token/日志/锁）可能被拦截，报 `open ...\.dws\.data.lock: Access is denied`。脚本会输出真实错误并以非零状态退出。请在本机终端直接运行，或使用可访问该目录的执行环境。

配置加载规则（见 `scripts/config.mjs`）：**进程环境变量 > `.dev.vars` > `wrangler.jsonc` > 内置默认值**。普通配置只在 `wrangler.jsonc` 维护；`.dev.vars` 只覆盖密钥和本机参数。

> 数据库是可选的：无数据库时候选池/因子等功能仍可运行（K 线现拉东财）；`/api/db/*`、Cron 落表、分析缓存需要数据库。

## 日常操作

### 修改普通配置

适用于模型、通道顺序、超时、开关、Cron 等，只编辑 `wrangler.jsonc`：

```bash
npm run config:check
npm run deploy
```

### 修改密钥

只编辑 `.dev.vars`。如果修改需要提交或共享给其他机器，再更新加密备份：

```bash
npm run config:check
npm run vars:seal   # 提交前执行；仅本机临时调试可跳过
npm run deploy
```

### 新机器恢复

```bash
npm install
npm run setup
npm run hooks:install
npm run config:check
npm run dev
```

## 部署到 Cloudflare Workers

线上只部署一个 Worker（前端资源 + API + Cron），全部功能内置。

**推荐流程：改一处 → 检查一次 → 部署一次**

```bash
npm run config:check   # 检查配置，不打印密钥值
npm run deploy         # 自动推送 .dev.vars 中的密钥，再部署 Worker
```

- 普通配置（模型、通道、开关、超时、Cron 等）只改 `wrangler.jsonc`。
- 密钥只改 `.dev.vars`；`npm run deploy` 会调用 `scripts/push-vars.mjs` 推送为 Cloudflare secrets。
- `.dev.vars` 中为空的可选密钥会自动跳过；本地数据库参数不会上传。
- 改了 `.dev.vars` 后，提交前记得执行 `npm run vars:seal` 更新加密备份。

**只预览密钥推送**：

```bash
npm run vars:push
npm run vars:push -- --push
npm run vars:push -- --push --only=GROQ_API_KEY,DXX_TOKEN
```

推送清单：`GROQ_API_KEY` / `OPENROUTER_API_KEY` / `MOVACLOUD_KEY` / `XINHUA_KEY` / `DINGTALK_WEBHOOK` / `DINGTALK_SECRET` / `DXX_TOKEN` / `ZHIHU_ACCESS_SECRET`。脚本只打印键名与值长度，不打印任何值。

部署说明：
- `triggers.crons`、`vars`（指数 / LLM 通道 / 超时）、`hyperdrive` 绑定均在 `wrangler.jsonc`。
- `hyperdrive` 的 `id` 指向已创建的 Hyperdrive 配置；换 Cloudflare 账号时需换成该账号下的 id。
- Workers 不读 `.dev.vars`；钉钉群消息靠本机 `npm run sync:dingtalk` 落库，Worker 从库读取。

### LLM 通道

通道链配置在 `wrangler.jsonc` 的 `LLM_CHAIN`（逗号分隔的通道 ID，**顺序即优先级**；第一个失败后自动切下一个）：

```
LLM_CHAIN=openrouter,groq,moma
```

线上以 `wrangler.jsonc` 为准；本地 `wrangler dev` / node 脚本可被 `.dev.vars` 的同名键覆盖（当前本地为 `moma,openrouter,groq`）。

每个通道的 **URL / 密钥变量名 / 模型必须显式配置**，缺少任一项即跳过该通道：

```dotenv
LLM_GROQ_BASE=https://api.groq.com/openai/v1
LLM_GROQ_KEY_ENV=GROQ_API_KEY          # 变量名，真实 key 走 wrangler secret / 本地 .dev.vars
LLM_GROQ_MODELS=openai/gpt-oss-120b
LLM_MOMA_BASE=https://moma.cmecloud.cn/v1
LLM_MOMA_KEY_ENV=MOVACLOUD_KEY
LLM_MOMA_MODELS=glm-5.3
LLM_OPENROUTER_BASE=https://openrouter.ai/api/v1
LLM_OPENROUTER_KEY_ENV=OPENROUTER_API_KEY
LLM_OPENROUTER_MODELS=openrouter/free
```

`<ID>` 对应 `LLM_CHAIN` 里的通道 ID（大写），三个变量含义：

| 变量 | 说明 |
|---|---|
| `LLM_<ID>_BASE` | OpenAI 兼容根地址（到版本号为止，不带 `/chat/completions`） |
| `LLM_<ID>_KEY_ENV` | 密钥变量名（线上指向 wrangler secret，本地指向 `.dev.vars` 里的变量） |
| `LLM_<ID>_MODELS` | 逗号分隔的模型列表 |

可选 ID 及能力特性（`workers/analyze/providers.mjs`）：

| ID | 能力特性 |
|---|---|
| `moma` | 移动云深度思考，thinking 保持 enabled |
| `groq` | 快通道；模型 `openai/gpt-oss-120b`，思考模式 `reasoning_effort=medium` + `include_reasoning=true`，联网走内置 `browser_search` 与 `search_web` 工具 |
| `openrouter` | 免费模型兜底 |

- 能力特性（thinking 等）由代码模板固定，不暴露配置覆盖，防止误关思考能力。
- OpenRouter 免费模型有 50 次/天限额（账户累计充值 $10 后升到 1000 次/天），失败请求也计数，详见 OpenRouter 官方文档。

**简称消歧不单独配置**：多候选公司消歧固定使用 `LLM_CHAIN` 最后一个通道的模型（通常是兜底/免费模型）。

### 分析任务超时预算

异步分析任务默认关闭总超时（`ANALYSIS_TASK_TIMEOUT=0`），不会因累计执行时间被强制终止；如需要可配置为正数，允许范围 180–1800 秒。单次 LLM 请求仍保留 `LLM_TIMEOUT`（当前 300 秒）的防挂死保护，主推演和简称消歧共享同一 deadline。请求超时后不在同一通道原地重试，避免两次慢请求耗尽预算。总 deadline 触发后会中断进行中的 LLM 请求，并把失败阶段与 Trace 一起写入任务进度。

LLM 超时会把最近 3 次可复现请求保存到任务进度的 `llmFailures`，包含接口、模型、阶段、通道/尝试/轮次、请求体和脱敏请求头；真实 API Key 不会保存。失败任务详情中可展开查看并复制报文，用于替换密钥后手动再次调用。

### 分析质量、Trace 与搜索状态

当前“多阶分析”是固定 Pipeline + 阶段内 ReAct 式工具循环；三个 layer 由一次最终 JSON 生成，尚未拆成四次独立推理。目标四阶段方案、实施顺序和当前代码事实见《催化推演-联网情绪分析-设计.md》。

- 运行自动化测试：`npm test`。
- 评估固定事件集：准备 `.tmp/analysis-results.json` 后执行 `npm run eval:analysis -- .tmp/analysis-results.json --output .tmp/analysis-quality.json`。输入格式与指标定义见设计文档；首次真实模型数值基线尚待批量测评。
- Trace 随成功结果保存在 `trace`，异步任务保存在 `progress.trace`，包含阶段、LLM 通道/轮次/Token、工具参数与结果摘要、耗时和错误；不记录密钥、完整提示词或完整工具原文。
- `search_web` 已接入知乎开放平台「全网搜索」`global_search` 接口（`Filter` 按 `publish_time` 做时间窗，`SearchDB=all`）。`SEARCH_PROVIDER=zhihu` 时优先使用 `SEARCH_API_KEY`，未设置则复用 `ZHIHU_ACCESS_SECRET`；密钥缺失或 provider 未实现时不会向模型暴露该工具。注意 `global_search` 不支持 `host=="zhihu.com"` 站内定向搜索。

## API 一览

| 路径 | 方法 | 说明 |
|---|---|---|
| `/api/db/health` `/api/db/tables` `/api/db/table/:name` | GET | 数据库只读查询（可配 `DB_TABLES` 白名单） |
| `/api/kline/*` | GET | 个股日 K（优先读表，回退现拉） |
| `/api/intraday/*` | GET | 分时量能（含竞价） |
| `/api/feat/*` | GET | 辨识度因子（请求时实时拉取计算）；候选池热榜读 `hot_stock`（每小时四源聚合），涨幅/成交额榜补非涨停强势股 |
| `/api/catalyst/events` | GET | 催化事件源（钉钉从库 / 新华实时） |
| `/api/analyze/tasks` | POST | 提交 AI 多阶分析异步任务；非强制提交命中缓存或复用同事件进行中/最近成功任务，`refresh:true` 才重新分析 |
| `/api/analyze/tasks/:id` | GET | 查询任务状态、进度与结果 |
| `/api/analyze` | POST | AI 多阶分析：`{event:{title,content},refresh?}`，结果带 MySQL 缓存 |
| `/api/push` | POST | 分析结果推送钉钉群 |

## 项目结构

```
workers/            Worker 源码（main: workers/index.js）
  index.js          路由入口 + Cron 注册
  analyze/          催化推演（prompt/LLM/标的映射/公司识别/缓存/卡片）
  fetch/            东方财富行情封装（日线/板块/情绪池/名称搜索/F10）+ 四源热榜（hot.js）
  cron.js           定时日线落表 + 每小时热榜落表
  store.js          daily_bar / hot_stock 读写（mysql2 + Hyperdrive）
  db.js kline.js intraday.js feat.js   只读行情接口
  events.js push.js                    事件源与钉钉推送
  stock/            前端静态资源（wrangler assets）
scripts/            本地脚本
  config-files.mjs  .dev.vars / wrangler.jsonc 解析与加载
  config.mjs        本地脚本配置适配
  config-doctor.mjs 配置检查
  deploy.mjs       推送密钥并部署
  push-vars.mjs    密钥分类推送
  wrangler-dev.mjs  本地 dev 启动器（拼 Hyperdrive 连接串）
  sync-launcher.mjs 本地启动时非阻塞触发钉钉同步（6 小时节流）
  sync-dingtalk.mjs 钉钉群消息同步
  catalyst/         钉钉事件源工具（供 sync-dingtalk.mjs 使用）
wrangler.jsonc      Worker 普通配置（vars / cron / hyperdrive / assets）
```