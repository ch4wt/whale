# CLAUDE.md — Project Conventions for new-api

## MANDATORY: Read AGENTS.md with the Read tool

Do not treat `@AGENTS.md` as loaded. Claude Code does not reliably inline that import.

Before any planning, coding, reviewing, or answering a project question, you MUST call the Read tool on the repo-root file `AGENTS.md` and wait for the full contents. This is the first action of every session and every new task.

Rules:

- Do not start from memory, summaries, or this file alone.
- Do not skip the Read because a previous turn mentioned AGENTS.md.
- Do not replace the Read with a grep, glob, or partial skim.
- After reading, follow every rule in `AGENTS.md` for the rest of the work.
- If the task touches `web/`, also Read `web/AGENTS.md` before editing frontend files.
- If the task touches billing as defined under **Billing rules (mandatory read gate)** in `AGENTS.md`, also Read `.agents/rules/billing.md` in full before planning or editing. Tasks outside that definition may skip it.

---

## CRITICAL: 项目真实架构与前后端边界（必读，严禁混淆）

本项目以 **new-api** 作为**用户管理、鉴权、计费与模型中继的后端底座**，而面向终端用户的实际聊天前端是 **小虎鲸聊天界面（`WhaleClient/web/`）**。历史上多次发生将小虎鲸前端误判为管理后台内置 Playground、或构建部署时漏掉小虎鲸前端的问题，所有会话必须严格遵守以下边界：

### 1. 目录与职责划分

| 模块路径 | 真实角色 | 技术栈 / 构建产物 | 说明 |
| --- | --- | --- | --- |
| 根目录 Go 代码（`main.go`, `router/`, `controller/`, `service/`, `model/`, `relay/` 等） | **后端核心服务（new-api 底座）** | Go 二进制（`new-api`，默认 `:3000`） | 负责用户管理、登录鉴权（Session / PAT / API Token）、模型中继（`/v1/*`）、管理接口（`/api/*`）、计费与日志 |
| `WhaleClient/web/` | **正式用户端聊天前端（小虎鲸 / Whale Girl / Chatbox）** | React 18 + TypeScript + Rspack（`WhaleClient/web/dist/`，开发 `:8090`） | **用户平时说的“chatbox / 聊天界面 / 小虎鲸前端”均指此处**（含 `src/demo/` 聊天主界面与 `src/gate/` 登录/用量/账单/充值门户）；配合 `WhaleClient/android-shell/` 与 `ios/` |
| `web/` | **new-api 管理后台与运维控制台** | React 19 + TypeScript + Rsbuild（`web/dist/`，开发 `:5173`） | 通过 `main.go` 的 `//go:embed web/dist` 内嵌在 Go 二进制中，仅用于管理员/控制台管理（包含 `features/lite-admin/` 精简后台，以及仅供控制台调试用的 `features/playground/`、`features/chat/`） |

### 2. 需求理解硬性约束（禁止将 Chatbox 误判为 Playground）

- **“chatbox / 聊天界面 / 对话页 / 小虎鲸前端” = `WhaleClient/web/`**：
  - 凡涉及终端用户聊天体验、会话/附件/Markdown/公式渲染、用户侧登录/余额/用量/充值展示，**目标目录是 `WhaleClient/web/`**（及其配套后端接口），**绝不是 `web/src/features/playground/` 或 `web/src/features/chat/`**。
- **`web/src/features/playground/` 只是后台内置调试工具**：
  - 仅当用户**明确**指定修改“new-api 管理后台 / 控制台 / Playground / lite-admin”时，才编辑 `web/` 下的对应页面。
- 若用户表述无法确定目标前端时，**先向用户确认**是改 `WhaleClient/web/`（小虎鲸聊天前端）还是 `web/`（管理后台），禁止默认按 `web/` 中的 Playground 实现。

### 3. 编译、打包与部署硬性约束（禁止只部署管理后台）

- **注意构建盲区**：根目录的 `makefile`（`build-web` / `all`）、`Dockerfile`、`Dockerfile.cn` **只构建并内嵌 `./web`（管理后台）**，默认**不会**构建或输出 `WhaleClient/web/`。
- 当用户要求**“编译 / 构建 / 部署前后端”**或交付运行环境时，**必须同时覆盖以下两部分**，不可只输出内嵌 `web/dist` 的 `new-api` 管理界面：
  1. **后端（`new-api`）**：若管理后台 `web/` 有变更，先在 `web/` 构建 `web/dist`；然后编译/启动 Go 后端（`new-api`），提供 `/api/*`、`/v1/*` 及后台管理能力。
  2. **用户端聊天前端（`WhaleClient/web/`）**：必须在 `WhaleClient/web/` 执行构建（`bun run build`，即 `rspack build -c rspack.config.ts`，输出到 `WhaleClient/web/dist/`；开发联调可用 `bun run dev` 在 `:8090` 启动，或用 `WhaleClient/tools/proxy-server.mjs` 托管 `WhaleClient/web/dist/` 并将 `/api/`、`/v1/`、`/avatars/` 转发至后端）。
- **部署与验收核对**：
  - 对外提供的 Web 入口（Nginx / 反向代理 / 静态托管 / 代理脚本）必须实际指向 **`WhaleClient/web/dist/`** 作为主前端，并将 `/api`、`/v1` 等后端路径代理到 `new-api` 服务；不能把 `new-api` `:3000` 根路径直接当成最终用户访问的聊天前端交付。
  - 验证部署结果时，需明确区分并分别确认：**小虎鲸聊天前端（`WhaleClient/web/`）** 可正常访问与对话，以及 **new-api 后端（及管理后台）** 服务正常。

### 4. 两套前端的命令区分

- **小虎鲸聊天前端（`WhaleClient/web/`）**：在 `WhaleClient/web/` 下执行 `bun run build`、`bun run type`（`tsc -p tsconfig.json`）、`bun run lint`（`oxlint src rspack.config.ts`）。其 `README.md` 为 `WhaleClient/README.md`。
- **new-api 管理后台（`web/`）**：在 `web/` 下遵循 `web/AGENTS.md`，执行 `bun run build`、`bun check -b`、`bun run lint`。

### 5. 版本号管理规范

- 版本号管理方案与语义化版本（SemVer）递增规则详见仓库根目录的 **`VERSIONING.md`**（当前版本为 `v0.1.1`，以根目录 `VERSION` 为基准真源，客户端通过 `WhaleClient/web/rspack.config.ts` 注入 `__APP_VERSION__` 并在 `WhaleClient/web/src/demo/app/version.ts` 暴露版本参数）。
