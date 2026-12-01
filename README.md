# cloud-deploy

基于 Cloudflare Workers 的 A 股行情与催化推演工作台：行情数据接口、事件驱动的多阶 AI 分析、标的映射与钉钉推送，单 Worker 部署（前端静态资源 + API + 定时任务）。

## 功能

- **行情接口**：日 K 线、分时量能、辨识度因子，只读；数据源东方财富
- **催化推演**：事件源（钉钉群消息从库 / 新华财经实时）→ LLM 多阶推演 → 板块匹配 → 成分股 + 资金确认 → 卡片渲染
- **舆情视角增强（可选）**：知乎直答 `zhida-thinking-1p5` 从大众关注角度对催化事件做定性判断，结果落在响应的 `zhidaPerspective` 字段；凭证缺失或未开启开关时自动跳过，不阻塞主链路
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

2. 准备配置文件（供本地脚本使用）。把 `config.example.json` 复制到**项目上一层目录**，重命名为 `cloud-deploy.config.json`，填入真实值：
   - 目录结构：`<父目录>/cloud-deploy/`（项目）+ `<父目录>/cloud-deploy.config.json`（配置）
   - 配置段：`db`（数据库）、`llm`（模型 API Key）、`xinhua`（新华财经 Key）、`dws`（钉钉 CLI 路径与群名）、`watchlist`
   - 该文件含密钥，**不要提交到仓库**；仓库内只保留 `config.example.json` 模板

3. 准备 Worker 运行时变量。把 `.dev.vars.example` 复制为项目内 `.dev.vars`，填入 MySQL 与 LLM 密钥（按需追加 `XINHUA_KEY`、`DINGTALK_WEBHOOK`、`DINGTALK_SECRET`）。该文件已被 `.gitignore` 忽略。

   **三个配置文件的分工**（不要混淆）：

   | 文件 | 用途 | 是否入库 |
   |---|---|---|
   | `.dev.vars.example` | 模板，列出全部可用变量与说明，无真实密钥 | 是 |
   | `.dev.vars` | 本地实际配置，`wrangler dev` 读取并注入 Worker 运行时 | 否（含明文密钥） |
   | `.dev.vars.enc` | `.dev.vars` 的 AES-256-GCM 加密版本，供新机器恢复 | 是 |

   本地改完 `.dev.vars` 后，用 `npm run vars:seal` 重新加密入库；新机器用 `npm run setup` 解密还原 `.dev.vars`。口令走环境变量 `DEV_VARS_KEY` 或交互输入（不回显），不写入仓库。

   > **本地调试不需要** `wrangler secret put`——那是把密钥写到线上 Cloudflare Worker 的命令。两者互不打通：`.dev.vars` 只作用于 `wrangler dev`，线上 secret 只作用于已部署的 Worker。

   **防止忘记同步**：仓库内 `scripts/hooks/pre-commit` 会在每次提交前比对 `.dev.vars` 与 `.dev.vars.enc` 的哈希（**无需口令**），不一致就拦住提交。新机器只需一次性启用：

   ```bash
   npm run hooks:install   # 等价于 git config core.hooksPath scripts/hooks，仅当前仓库生效
   ```

   启用后：
   - 改了 `.dev.vars` → 提交前执行 `npm run vars:seal`，否则 hook 会拦下并提示
   - 拉取到他人更新的 `.dev.vars.enc` → 执行 `npm run setup` 重新解密，否则哈希不符同样会被拦
   - hook 会继续调用原先全局的 pre-commit（如 MQ `autoStartup` 检查），不会丢失原有保护
   - 确需跳过（不推荐）：`git commit --no-verify`

4. 启动：
   ```bash
   npm run dev              # 本地站点 http://127.0.0.1:8787
   npm run catalyst:server  # 独立催化分析服务 http://127.0.0.1:8788（可选，线上不需要）
   ```
   `npm run dev` 会自动从配置文件拼出 Hyperdrive 本地连接串，无需手填。

5. 同步钉钉群消息到数据库（可选）：
   ```bash
   npm run sync:dingtalk             # 同步最近 1 天
   npm run sync:dingtalk -- --days 7 # 同步最近 7 天
   ```
   按 `message_id` 去重、幂等，数据落 `dingtalk_message` 表。依赖本机 `dws` CLI（钉钉 OAuth），只能在本机运行；如需定时同步，用本机计划任务/cron 周期调用。

   > 在受限环境（如 CodeBuddy 沙箱）中运行时，dws 访问用户主目录 `.dws`（token/日志/锁）会被拦截，报 `open ...\.dws\.data.lock: Access is denied`。此时脚本会打印真实错误并明确失败，**不会误报"无新消息"**。请在本机终端直接运行，或以绕过沙箱的方式执行。

配置加载规则（见 `scripts/config.mjs`）：**环境变量 > 上一层配置文件 > 内置默认值**；也可用 `CLOUD_DEPLOY_CONFIG` 环境变量指定配置文件绝对路径。

> 数据库是可选的：无数据库时候选池/因子等功能仍可运行（K 线现拉东财）；`/api/db/*`、Cron 落表、分析缓存需要数据库。

## 部署到 Cloudflare Workers

线上只部署一个 Worker（前端资源 + API + Cron），全部功能内置。

**1. 一次性配置敏感凭证**（wrangler secret，加密存储、不入库）：
```bash
npx wrangler secret put GROQ_API_KEY       # Groq Key（可选）
npx wrangler secret put OPENROUTER_API_KEY # OpenRouter Key（可选）
npx wrangler secret put XINHUA_KEY         # 新华财经 MCP Key
npx wrangler secret put DINGTALK_WEBHOOK   # 钉钉群机器人 Webhook 地址
npx wrangler secret put DINGTALK_SECRET    # 钉钉加签密钥（SEC 开头）
npx wrangler secret put ZHIHU_ACCESS_SECRET # 知乎直答 Access Secret（可选，舆情视角增强用）
```
> 钉钉若用"自定义关键词"模式，改设 `DINGTALK_KEYWORD` 而非 `DINGTALK_SECRET`。

**一键推送**：本机 `.dev.vars` 已填好密钥时，可批量推送到线上，密钥经 stdin 传递、不打印：

```bash
npm run secrets:push                                   # 推送全部已配置的 secret
npm run secrets:push -- GROQ_API_KEY OPENROUTER_API_KEY # 只推送指定项
```

推送清单：`GROQ_API_KEY` / `OPENROUTER_API_KEY` / `MOVACLOUD_KEY` / `XINHUA_KEY` / `DINGTALK_WEBHOOK` / `DINGTALK_SECRET` / `DXX_TOKEN` / `ZHIHU_ACCESS_SECRET`。`.dev.vars` 里为空的项自动跳过。`LLM_CHAIN` / `LLM_*_BASE` / `LLM_*_MODELS` 等非敏感配置在 `wrangler.jsonc`，部署即生效，无需推送。

**2. 部署**：
```bash
npm run deploy
```

部署说明：
- `triggers.crons`、`vars`（watchlist / 指数 / LLM 通道）、`hyperdrive` 绑定均已在 `wrangler.jsonc`，无需额外配置
- `hyperdrive` 的 `id` 指向已创建的 Hyperdrive 配置；**换 Cloudflare 账号时需换成该账号下的 id**
- Workers 不读本地配置文件；钉钉群消息靠本机 `npm run sync:dingtalk` 落库，Worker 从库读取（钉钉开放平台限制：群机器人 Webhook 只能发不能收）

### LLM 通道

通道链配置在 `wrangler.jsonc` 的 `LLM_CHAIN`（逗号分隔的通道 ID，**顺序即优先级**；第一个失败后自动切下一个）：

```
LLM_CHAIN=groq,openrouter
```

每个通道的 **url / key 变量名 / model 全部由配置提供**（无模板默认值），缺任一项即跳过该通道：

```dotenv
LLM_GROQ_BASE=https://api.groq.com/openai/v1
LLM_GROQ_KEY_ENV=GROQ_API_KEY          # 变量名，真实 key 走 wrangler secret / 本地 .dev.vars
LLM_GROQ_MODELS=qwen/qwen3.8-27b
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
| `groq` | 快通道（Preview 可能被下线，稳定替代 `openai/gpt-oss-120b`） |
| `openrouter` | 免费模型兜底 |
| `zhida` | 知乎直答（自定义鉴权头 / 精简请求体） |

- 能力特性（thinking / 鉴权头 / 精简请求体）由代码模板固定，不暴露配置覆盖，防止误关思考能力或破坏鉴权。
- OpenRouter 免费模型有 50 次/天限额（账户累计充值 $10 后升到 1000 次/天），失败请求也计数，详见 OpenRouter 官方文档。

**独立 LLM 路径**：除主推演链外，还有一条独立调用路径——知乎舆情轮，由 `LLM_ZHIDA_ROUND_*`（`BASE / KEY_ENV / MODELS` 三件套）配置，配合 `ZHIHU_PERSPECTIVE` 开关。

**简称消歧不单独配置**：多候选公司消歧固定使用 `LLM_CHAIN` 最后一个通道的模型（通常是兜底/免费模型）。

### 知乎直答（舆情视角增强，可选）

在催化推演的标的分析之后增加一轮深度思考，从大众关注 / 舆情角度给出定性判断，结果落在响应的 `zhidaPerspective` 字段。未配置凭证或开关关闭时自动跳过，不影响主链路。

**1. 取得凭证**

在知乎开放平台创建应用并取得 Access Secret（`developer.zhihu.com`）。

**2. 线上启用**（三步）

> 仅当需要在**已部署的 Worker** 上生效时才做这一步；本地调试用 `.dev.vars` 即可，不必执行 `wrangler secret put`。两者是两套独立的密钥存储。

```bash
# a. 写入 secret（只写一次，加密存储；按提示粘贴 Access Secret）
npx wrangler secret put ZHIHU_ACCESS_SECRET

# b. 打开开关：把 wrangler.jsonc 中 ZHIHU_PERSPECTIVE 由 "off" 改为 "on"

# c. 重新部署（vars 改动需部署才生效）
npm run deploy
```

**3. 本地调试**

在 `.dev.vars` 追加：

```dotenv
ZHIHU_ACCESS_SECRET=你的AccessSecret
ZHIHU_PERSPECTIVE=on
# ZHIHU_TIMEOUT=300000   # 可选，毫秒；缺省沿用 LLM_TIMEOUT
```

`npm run dev` 后即可在本地响应中看到 `zhidaPerspective`。若只想本地开启、不影响线上，用 `.dev.vars` 覆盖开关即可，**不要改 `wrangler.jsonc`**。改完 `.dev.vars` 记得 `npm run vars:seal` 更新加密文件，否则新机器解出的不是最新配置。

**4. 验证**

```bash
curl -s -X POST 'http://127.0.0.1:8787/api/analyze' \
  -H 'Content-Type: application/json' \
  -d '{"event":{"title":"AI Agent 概念持续发酵","content":"某板块受事件催化大幅波动"}}' \
  | grep -o '"zhidaPerspective":{[^}]*}'
```

返回含 `"enabled":true` 且有 `summary` 即生效；`"enabled":false` 时看 `reason` 区分是凭证缺失还是开关未开。

> 深度思考档较慢，超时默认沿用 `LLM_TIMEOUT`（300000ms），可用 `ZHIHU_TIMEOUT` 单独调整。思考过程 `reasoning_content` 会保留在结果的 `reasoning` 字段，**不关闭 thinking**。调用失败（额度 / 鉴权 / 网络）时该轮自动跳过并记日志，主分析结果照常返回。

**5. 可选：作为通用推演通道**

如需让直答参与主推演（而不只是舆情轮），在 `LLM_CHAIN` 加 `zhida`，并按配置驱动规则填三项：

```
LLM_CHAIN=groq,openrouter,zhida
LLM_ZHIDA_ROUND_BASE=https://developer.zhihu.com/v1
LLM_ZHIDA_ROUND_KEY_ENV=ZHIHU_ACCESS_SECRET
LLM_ZHIDA_ROUND_MODELS=zhida-thinking-1p5
```

- `zhida` 的能力特性（鉴权头 `{timestamp}` / 精简请求体 / 无工具循环）由 `workers/analyze/providers.mjs` 模板固定，不需配置
- 本地需在 `.dev.vars` 填 `ZHIHU_ACCESS_SECRET`，线上走 `wrangler secret put ZHIHU_ACCESS_SECRET`

## API 一览

| 路径 | 方法 | 说明 |
|---|---|---|
| `/api/db/health` `/api/db/tables` `/api/db/table/:name` | GET | 数据库只读查询（可配 `DB_TABLES` 白名单） |
| `/api/kline/*` | GET | 个股日 K（优先读表，回退现拉） |
| `/api/intraday/*` | GET | 分时量能（含竞价） |
| `/api/feat/*` | GET | 辨识度因子（现拉现算）；候选池热榜读 `hot_stock`（每小时四源聚合），涨幅/成交额榜补非涨停强势股 |
| `/api/catalyst/events` | GET | 催化事件源（钉钉从库 / 新华实时） |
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
  config.mjs        统一配置加载器
  wrangler-dev.mjs  本地 dev 启动器（拼 Hyperdrive 连接串）
  sync-dingtalk.mjs 钉钉群消息同步
  catalyst/         独立催化分析服务（本地可选）
wrangler.jsonc      Worker 配置（vars / cron / hyperdrive / assets）
config.example.json 上一层配置文件模板
.dev.vars.example   本地 Worker 变量模板
```