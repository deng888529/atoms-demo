# 部署说明（Render / Hugging Face Spaces）

本项目是零依赖的 Node.js 应用（Node ≥ 22.13，内置 `node:sqlite`），仓库已包含 `Dockerfile` 与 `render.yaml`，可直接用 Docker 方式部署。

## 必填环境变量

| 变量 | 值 | 说明 |
|---|---|---|
| `ANTHROPIC_API_KEY` | 你的智谱 API Key | 在智谱开放平台控制台创建，**不要写进仓库** |
| `ANTHROPIC_BASE_URL` | `https://open.bigmodel.cn/api/anthropic` | 智谱 Anthropic 兼容端点（默认值已内置） |
| `ATOMS_MODEL` | `glm-4.5-flash` | 免费 Flash 模型（默认值已内置） |

`PORT` 由平台自动注入，无需手动配置。

> 注意：`ANTHROPIC_*` 系统环境变量优先级高于 `.env`，云端部署不需要 `.env` 文件，直接在平台的环境变量里配置即可。

---

## 方案 A：Render 免费 Web Service（推荐）

1. 打开 Render 控制台，用 GitHub 账号登录
2. **New → Web Service**，连接仓库 `deng888529/atoms-demo`
3. 配置：
   - Language / Runtime：**Docker**（会自动识别 `Dockerfile`）
   - Instance Type：**Free**
   - Region：任选（如 Singapore）
4. 在 **Environment Variables** 中添加：
   - `ANTHROPIC_API_KEY` = 你的智谱 Key
   - `ANTHROPIC_BASE_URL` = `https://open.bigmodel.cn/api/anthropic`
   - `ATOMS_MODEL` = `glm-4.5-flash`
5. 点击 **Deploy Web Service**，等待构建完成，得到公开链接 `https://<service-name>.onrender.com`

也可以直接用 Blueprint 方式：Render 控制台 **New → Blueprint**，选择本仓库，`render.yaml` 会自动创建服务，之后只需补填 `ANTHROPIC_API_KEY`。

### 环境变量补充说明

- `ATOMS_MODEL`：默认 `glm-4-flash`（智谱免费 Flash 模型；免费模型高峰期可能限流/不可用，代码会自动重试并切换 `ATOMS_FALLBACK_MODELS`，智谱端点默认 `glm-4.5-flash,glm-4-flash-250414,glm-4.7-flash`）
- `ATOMS_FALLBACK_MODELS` / `ATOMS_LLM_TIMEOUT_MS` / `ATOMS_LLM_MAX_ATTEMPTS` / `ATOMS_TURN_TIMEOUT_MS` / `ATOMS_SANDBOX_TIMEOUT_MS`：可选，均有默认值，见 README 环境变量表

### Render 免费实例注意事项

- 15 分钟无访问会自动休眠，首次访问冷启动约 30–60 秒，属正常现象
- 磁盘为临时磁盘：实例重启或重新部署后，SQLite 中生成的应用与数据会重置（演示前重新生成即可）
- 免费实例有 512MB 内存限制，本项目零依赖、内存占用很小，足够使用

---

## 方案 B：Hugging Face Spaces（Docker）

1. 登录 Hugging Face，**New Space**
2. 填写名称，SDK 选择 **Docker**，Template 选 **Blank**，可见性选 **Public**
3. 在 Space 的 **Settings → Variables and secrets** 添加 Secret：
   - `ANTHROPIC_API_KEY` = 你的智谱 Key
4. 在本仓库新增的 Space 里提交文件（可以直接把仓库文件导入 Space 的 Files，或在本仓库根目录放置 `README.md` 的 Space 配置头）
   - Space 需要的 `README.md` 头部示例：
     ```yaml
     ---
     title: Atoms Demo
     app_port: 3000
     ---
     ```
   - 启动后公开链接形如 `https://<user>-<space>.hf.space`
5. 若使用本仓库 `Dockerfile`，注意把 `README.md` 的 Space 元信息头放在 Space 仓库的 README 中（本仓库 README 是项目说明，不要直接覆盖）

> 提示：Hugging Face Space 的默认存储同样是临时的，重启后数据会重置；需要长期保留数据可挂载付费 Persistent Storage 或改用外部数据库。

---

## 上线后自检

1. 访问 `https://<公开链接>/api/health`，应返回 `{"ok":true,"model":"glm-4.5-flash","llmConfigured":true}`
2. 打开首页，输入「做一个极简待办清单」，等待 1–2 分钟生成，预览区出现可交互应用
3. 在生成的应用里新增一条待办，刷新页面数据仍在（SQLite 持久化生效）
4. 点击右上角「发布」，打开公开链接 `/s/<slug>/` 可免登录访问
