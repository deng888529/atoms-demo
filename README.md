# Atoms Demo

用一句话描述想法，AI Agent（Atoms）为你生成完整可交互的网页应用，并在工作台中实时预览、持久化数据、迭代修改。

> 本项目是为 ROOT 全栈岗位笔试完成的 **Atoms Demo**：一个类似 [atoms.dev](https://atoms.dev/) 的「智能体驱动应用生成」平台原型。
> 零第三方依赖，仅需 Node.js ≥ 22.5（内置 `node:sqlite`）。

**🌐 在线体验**：https://atoms-demo-jye1.onrender.com/ （Render 免费实例，闲置后会休眠，首次访问冷启动约 30–60 秒；重启后 SQLite 数据会重置）

## ✨ 核心能力

| 能力 | 说明 |
|------|------|
| 💬 **对话式生成** | 在首页输入一句话（或点击示例灵感），Agent 规划、命名应用并写出 `index.html` 等文件 |
| 🔁 **多轮迭代修改** | 在同一个项目继续对话，Agent 先读文件再用 `edit_file`/`write_files` 修改 |
| ⚡ **流式过程可见** | 基于 SSE 实时展示 Agent 的思考、工具调用步骤（写入了哪些文件、改了什么） |
| 🖥️ **实时预览** | 生成过程中自动刷新 iframe 预览；支持桌面 / 手机设备切换、新标签页打开 |
| 💾 **真实数据持久化** | 每个生成的应用运行时自动注入 `window.atomsData` SDK（增删改查 + SQLite 落库），刷新/重开仍然保留数据 |
| 📊 **数据浏览器** | 「数据」页签可视化管理生成应用写入的所有 collection 记录，支持删除 |
| 🕘 **版本快照与回滚** | 每次修改前自动存档；「历史」页签可手动存档、一键恢复到任意版本（延展能力） |
| 📁 **代码查看、搜索 & 导出** | 「代码」页签查看文件树与源码，支持项目内搜索（文件名/路径/内容，命中高亮），可一键导出 `index.html` |
| 🚀 **发布上线（Publish / Update / Unpublish）** | 一键发布生成当前快照为公开链接 `/s/:slug/`（无需登录访问，独立于预览）；修改后可「更新发布」，随时可「取消发布」；内置访问量 / 独立访客统计（cookie 去重） |
| 🎯 **设计模式（点选元素修改）** | 在预览中点选任意元素（高亮 + 选择器/文本/HTML 采集），随后在对话里描述修改，Agent 带着选中元素上下文精准改动 |
| 🧭 **控制台 & 一键修复（Console / Resolve）** | 捕获预览页 `window.error`、`unhandledrejection`、`console.error`，在「控制台」页签展示；点「一键修复」把报错发给 Agent 自动定位并修复 |
| 💬 **Prompt Queue（消息排队）** | 生成过程中继续输入的消息自动排队，当前轮结束后依次自动发送，可随时移出队列 |
| 📎 **附件上下文** | 对话支持上传文本/图片附件（≤3MB），文本内联进上下文，图片以多模态 block 传给模型 |
| 🧠 **模型选择 & 用量统计** | 顶部可切换模型（`ATOMS_MODELS` 配置），每条回复显示本次消耗的 input/output tokens |
| 📦 **项目管理** | 侧边栏列出全部应用，支持重命名、删除、刷新页面后继续 |
| ⏹️ **可中止生成** | 生成过程中可随时点停止按钮（会立即中止在途的模型请求） |
| 🛡️ **限流 / 超时自动重试** | 模型 429 限流、5xx、网络或超时错误自动指数退避重试（遵循 Retry-After），主模型持续不可用时自动切换备用免费模型（`ATOMS_FALLBACK_MODELS`），SSE 心跳防止代理断连，界面实时显示重试/切换进度 |
| 🧊 **后端执行沙箱** | 生成的应用可带 `server.js`（`async function handle(req, env)`），由**独立子进程 + node:vm** 执行：无 process/require/fs/网络、3 秒超时、128MB 内存上限；前端通过 `window.atomsBackend.call(action, payload)` 调用，`env.data` 与 `atomsData` 共享同一持久化数据；工作台「沙箱」页签可手动运行与查看日志 |

## 🚀 本地运行

```bash
# 1. 环境：Node.js >= 22.5（无需 npm install，零依赖）
node -v

# 2. 配置模型（默认使用智谱 GLM 免费模型，Anthropic 协议兼容）
cp .env.example .env
# 编辑 .env，填入智谱 API Key（https://open.bigmodel.cn 控制台 -> API Keys）
# 也支持任意其他 Anthropic Messages API 兼容端点

# 3. 启动
npm start
# → http://localhost:3000
```

打开 http://localhost:3000 ，点击一个示例灵感或输入想法，等待 Agent 生成即可。

> 提示：系统环境变量优先于 `.env`。如果本机 shell 里已设置过 `ANTHROPIC_*`，启动时请用
> `env -u ANTHROPIC_BASE_URL -u ANTHROPIC_API_KEY -u ANTHROPIC_CUSTOM_HEADERS npm start` 以确保使用 `.env` 中的配置。

### 环境变量

| 变量 | 必填 | 默认 | 说明 |
|------|:---:|------|------|
| `ANTHROPIC_API_KEY` | ✅ | – | 模型 API Key（未配置时界面会提示，聊天接口返回 503） |
| `ANTHROPIC_BASE_URL` | | `https://open.bigmodel.cn/api/anthropic` | Anthropic Messages 兼容端点（默认智谱 GLM） |
| `ATOMS_MODEL` | | `glm-4.5-flash` | 默认使用的模型（需支持 tool use，智谱免费 Flash 系列） |
| `ATOMS_MODELS` | | 同 `ATOMS_MODEL` | 可选模型列表（逗号分隔），供顶部模型下拉切换 |
| `ANTHROPIC_CUSTOM_HEADERS` | | – | 额外请求头，每行 `Name: value`（兼容代理网关时用） |
| `PORT` | | `3000` | HTTP 端口 |
| `ATOMS_DATA_DIR` | | `./data` | SQLite 数据目录 |
| `ATOMS_MAX_ITERATIONS` | | `18` | 单轮对话最大工具循环步数 |
| `ATOMS_FALLBACK_MODELS` | | 智谱端点默认 `glm-4.5-flash,glm-4-flash-250414,glm-4.7-flash` | 主模型限流/不可用/未写文件时依次尝试的备用模型 |
| `ATOMS_LLM_TIMEOUT_MS` | | `60000` | 单次模型请求超时（毫秒），超时按可重试处理 |
| `ATOMS_LLM_MAX_ATTEMPTS` | | `4` | 单个模型的最大尝试次数（指数退避 1.5s/3s/6s…） |
| `ATOMS_TURN_TIMEOUT_MS` | | `240000` | 单轮对话总时间预算；到时会保留已写入的文件并给出提示 |
| `ATOMS_SANDBOX_TIMEOUT_MS` | | `3000` | 后端沙箱单次执行超时（毫秒） |

## 🧪 测试

```bash
npm test
```

覆盖 25 个用例：路径穿越防护、项目/消息/文件/快照生命周期、生成应用数据 CRUD 与项目隔离、工具调用（写入/编辑/唯一匹配校验/删除/改名）、预览 SDK 注入与绝对路径改写（含运行时错误上报、atomsBackend）、HTTP 全链路 API（含无 Key 时 503、快照恢复、静态资源服务）、发布/更新/取消发布与访问统计、附件 CRUD 与校验、模型列表与项目模型设置、**后端沙箱**（env.data 读写落库、越权访问拦截、超时强杀、缺失 handler 处理）以及**模型重试/降级**（429 退避重试、401 不重试、主模型限流后切换备用模型并成功写文件、模型只回文本不写文件时先提醒再写）。

## 🏗️ 架构

```
浏览器 (public/)
 ├─ 首页：想法输入 + 灵感卡片          ── POST /api/projects  → 新建应用
 ├─ 工作台：对话(SSE) | 预览(设计模式)/代码(搜索)/数据/历史/控制台
 │    └─ fetch /chat (SSE events) ─────────────┐
 └─ 预览 iframe /preview/:id/                  │
        └─ 注入 atomsData SDK ──► /api/app/:id/data/:collection（CRUD）
                                               ▼
Node 服务 (server/index.js, 仅 node:http + node:sqlite)
 ├─ agent.js  Agent 循环：调模型 → 执行工具 → 回填 tool_result → 直至自然语言回复
 │    └─ 工具集：set_project_name / write_files / edit_file / read_file / list_files / delete_file
 ├─ llm.js    Anthropic Messages API 客户端（fetch，兼容代理的 SSE/JSON 响应）
 ├─ preview.js 预览服务 + SDK 注入 + 绝对路径改写
 ├─ sandbox.js / sandbox-runner.js 后端沙箱：独立子进程 + node:vm 执行生成的 server.js，无 fs/网络/process，超时强杀
 ├─ db.js    SQLite 存储：projects / messages / files / snapshots / app_data /
 │           publications / publish_visits / attachments
 └─ config.js .env 加载与配置
```

### Agent 循环设计

1. 用户消息写入 `messages`，若项目已有文件则先自动创建快照；
2. 将「当前项目文件列表」注入 system prompt，让模型始终知道项目现状；
3. 调用模型（带 6 个文件操作工具）；
4. 模型返回 `tool_use` → 服务端执行 → 以 `tool_result` 回填 → 继续下一轮，最多 18 步；
5. 每次工具事件（`tool_start` / `tool_end` / `files_written` / `project_name`）通过 SSE 实时推送给前端；
6. 模型不再调用工具时输出最终自然语言总结，推送 `done` 并刷新预览。

### 生成应用的持久化方案

Atoms 的核心体验是「生成的应用立刻能用且数据不丢」。这里的取舍是：

- 生成的是纯静态单页（HTML/CSS/JS 全内联或相对路径），**无需构建、无需 npm**，降低生成失败率；
- 预览服务在 HTML `<head>` 中自动注入 `window.atomsData` SDK，SDK 调 `/api/app/:projectId/data/:collection` 落到 host 的 SQLite；
- 项目 ID 由服务端按 URL 绑定，生成应用无需关心鉴权/配置，代码量极小；
- 不依赖 localStorage（清缓存/换设备即丢），也不要求用户单独提供后端。

## 📡 API 一览

| 方法 | 路径 | 说明 |
|------|------|------|
| GET | `/api/health` | 健康检查、模型是否就绪 |
| GET/POST | `/api/projects` | 应用列表 / 新建应用 |
| GET/PATCH/DELETE | `/api/projects/:id` | 应用详情 / 重命名、切换模型 / 删除 |
| POST | `/api/projects/:id/chat` | 发送消息（可带 `attachments`、`model`），SSE 流式返回 Agent 事件 |
| POST | `/api/projects/:id/cancel` | 中止当前生成（中断在途模型请求） |
| POST | `/api/projects/:id/publish` | 发布 / 更新发布，返回公开链接与 slug |
| POST | `/api/projects/:id/unpublish` | 取消发布 |
| GET/POST | `/api/projects/:id/attachments` | 附件列表 / 上传（文本或 base64 图片） |
| DELETE | `/api/projects/:id/attachments/:aid` | 删除附件 |
| GET | `/s/:slug/*` | 已发布应用的公开访问（注入 SDK + 访问统计） |
| GET | `/api/projects/:id/files` | 应用全部文件（含内容） |
| GET | `/api/projects/:id/files/content?path=` | 单个文件内容 |
| GET/POST | `/api/projects/:id/snapshots` | 快照列表 / 手动存档 |
| POST | `/api/projects/:id/snapshots/:sid/restore` | 恢复到指定快照 |
| GET | `/api/projects/:id/data/:collection` | 数据浏览器读取 |
| GET/POST | `/api/app/:id/data/:collection` | 生成应用：列表 / 新增 |
| GET/PATCH/DELETE | `/api/app/:id/data/:collection/:rid` | 生成应用：读取 / 更新 / 删除 |
| GET | `/preview/:id/*` | 实时预览（HTML 注入 SDK，SPA 兜底） |

SSE 事件类型：`thinking`、`text_delta`、`tool_start`、`tool_end`、`files_written`、`project_name`、`file_deleted`、`done`（含 `usage` / `model`）、`error`、`stopped`。
预览页与宿主页通过 `postMessage` 通信：`atoms:preview-error`、`atoms:preview-console`。

## 📝 实现思路、取舍与未完成项

详见 [docs/DESIGN.md](docs/DESIGN.md)。
