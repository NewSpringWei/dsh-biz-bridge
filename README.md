# dsh-biz-bridge

**DeepSeek Harness（DSH）业务桥接插件** —— 通过标准 HTTP 协议把 DSH 的 agent
能力开放给业务系统。业务方只发一个带签名的 HTTP 请求，就能拿到流式（SSE）或
回调两种响应；`session_id` 复用即多轮上下文，任务调度与日志全由插件落 SQLite。
**附件双向转接**：业务方用 URI 提交图片/文件（插件拉取并落到该 client 的工作目录），
agent 产出的文件也会被发现、登记并以签名下载接口回传。

**安全**：面向**可信业务系统**（持私钥、经签名认证的合作方）——通道可信，但业务方转发过来的
内容可能源自更上游，故内容层仍按不可信处理。插件负责入口校验（签名、SSRF、路径越界、越权、
附件体量与完整性）与 agent 能力约束（`security.denyTools` 移除工具、`security.sandboxMode: read-only`
拒绝写入与删除）；**读边界与容器隔离由运行时承担**——详见 [`docs/security.md`](docs/security.md)。

**业务能力平台（P4）**：把「能力」作为可发布单元接入——能力包（`capabilities/`）里的元数据、`SKILL.md`（通用 Skill 协议）+ 运行期用户模板、浏览器端 SDK 源码，经发布脚本落到 SQLite 与 `<runtime>/capabilities/` 制品目录；业务方经 `/bizbridge/cap/<client>/<slug>/chat|upload` 调用（浏览器 SDK 直传附件，不经业务后端）。提示词模板采用通用 Skill 协议（`SKILL.md`：YAML frontmatter + Markdown 正文，运行时以正文作为系统指令、不做变量渲染；运行期 `user_template` 独立渲染 `{{变量}}`），分**草稿 / 已发布 / 生效**三态：已发布内容冻结、修改须另存新草稿，生效指针只能指向已发布版本；SDK 制品独立版本轴，由桥接在下发 sdk.js 时按 sha256 指纹锁定（业务页面无感）。提示词模板编辑器参考技能仓库的编辑页：主档元数据表单 + 引导/原文双模式编辑 + 状态/来源侧栏；配置 `biz.skillRepository.baseUrl` 后可「从技能仓库导入」当前已发布 Skill 为内部草稿（记录来源、沿用 user_template、不自动发布/生效）。管理台 `/bizbridge/admin` 管理能力、模板、制品与客户端分配，另有审计与 token 用量。细节见 [`capabilities/README.md`](capabilities/README.md)。

**语音输入（0.2.2 dev）**：`POST /bizbridge/api/v1/speech/transcribe` 把一段规范 WAV 交给 DSH「语音输入」插件的识别服务并返回文字。与 DSH 官方语义一致：先转文字、业务把文字放进输入框，用户确认后随文字、附件照常走现有 `/stream` 或 `/callback`；转写本身不建任务、不写会话、不落盘音频、不触发模型。需宿主启用官方可选语音输入插件（未启用时该端点返回 503，bridge 其它功能不受影响）；`biz.speech.*` 可设置开关、音频上限、超时与固定识别 Provider/语言。**能力页面内的 SDK（如 form-mate 填表助手）** 用麦克风按钮调用能力域入口 `POST /bizbridge/cap/<client>/<slug>/speech`（复用能力发布/分配、SDK 指纹与业务 authorize），识别文字插回输入框后再按原流程发送；语音转文字本身不是独立能力，也不单独发布 SDK。

- **当前版本**：`0.2.2`（未发布开发版本；源码；`release/` 下的同名 tgz 即在库发布包，源码改动后需重建，见「产物一览」）
- **一个包两种角色**：主入口 `.` 是 GUI 里的轻量面板（`lib/panel.mjs`，不建目录、不开库、不起进程）；`./runtime` 是业务桥接服务本体（`lib/index.mjs`，在 `bizbridge` profile 里跑）。随包 `cordis.patch.yml` 只声明面板行，runtime 行由目标 profile 的用户层补丁写入。
- **源码即仓库根**：完整插件工程即本目录，代码随便看、随便改。

## 产物一览

| 产物 | 位置 | 说明 | 入库 |
|---|---|---|---|
| 插件发布包 | `release/dsh-biz-bridge-<version>.tgz` | 唯一发布单元：`lib/`、`client.js`、`locale/`、`public/static/`（含管理台）、`docs/`、`cordis.patch.yml`、`package.json` | 是 |
| 服务端构建产物 | `lib/*.mjs` | tsdown 输出（`index.mjs` 服务本体、`panel.mjs` 面板、共享 chunk）；随 tgz 分发 | 构建产生 |
| 管理台前端 | `public/static/admin/` | `admin-ui/`（独立 React 工程）的 Vite 构建产物；访问 `/bizbridge/admin` | 构建产生 |
| 接入测试页 | `public/static/client.html`、`common.js`、`style.css` | 手写静态页（不过构建）；访问 `/bizbridge/static/client.html` | 是 |
| 能力 SDK 制品 | `capabilities/<slug>/sdk/dist/sdk.js` | esbuild 打出的单文件 IIFE，能力源自带构建；**不随 tgz** | 构建产生（gitignore） |
| 运行时数据 | `<runtime>/`（默认 `<DSH_HOME>/dsh-biz-bridge-home/runtime`） | 见下方目录树：SQLite、client 公钥、能力制品、日志、工作区 | 否 |
| 便携部署包 | `dist/<插件版本>-<平台>/`（及 zip） | `tools/bundle` 组装的「Node + DSH + pnpm + nginx + 插件 + 能力包」，数百 MB | 否（gitignore） |

**tgz 里有什么**：`lib/`（服务与面板）、`client.js`、`locale/*.json`、`public/static/`（管理台 + 接入测试页）、`docs/`、`cordis.patch.yml`、改写后的 `package.json`（peer/依赖写公开区间）。能力源 `capabilities/` **不在包内**，由 `publish-capability.mjs` 发布进运行时数据根。

**运行时数据根**（首次启动自动创建）：

```text
<runtime>/
├─ clients/                        # clients.json + <clientId>.pem（旧部署的导入来源）
├─ capabilities/<slug>/<version>/sdk.js   # 能力 SDK 制品（发布脚本上传）
├─ data/dsh-biz-bridge.db          # SQLite：任务 / 能力 / 模板 / 制品元数据 / 审计 / 用量 / 上下文快照
├─ data/backups/                   # 已有文件库 biz schema 升级前自动生成的一致性备份（VACUUM INTO + 校验）
├─ logs/                           # dsh_biz_bridge_<yyyymmdd>.log
├─ attachments/inbound/<task_id>/  # 入站附件私有区（不在 agent 工作目录内）
└─ workspace/<clientId>/           # client 工作区根（面板归组 / 历史会话 cwd）
   └─ sessions/<sessionKey>/        # 新会话独立 cwd（per-session 隔离）
```

## 快速开始（clone 之后）

**准备**：Node `^24.22.3 || >=26.13.1`（DSH 0.4.0-rc.1 的引擎要求）；`pnpm`（10.x/11.x）；一台装了 DSH 的机器（有 `dsh` 命令即可，普通用法不需要 web/GUI）。

### 1. 拿到安装包（二选一）

```bash
# A. 直接用仓库随附的发布包
ls release/dsh-biz-bridge-0.2.2.tgz

# B. 从源码构建（产物同样写到 release/）
npm install --prefix admin-ui   # 管理台是独立前端工程；不装也行，pnpm build 会自动补装
pnpm install                    # 根：只装 tsdown
pnpm build                      # 管理台 → public/static/admin/，tsdown → lib/
npm run release                 # → release/dsh-biz-bridge-0.2.2.tgz
```

### 2. 建 profile 并安装（只做一次）

```bash
dsh plugin --profile bizbridge add ./release/dsh-biz-bridge-0.2.2.tgz
```

会先自动带上 `@deepseek-ai/dsh-base` 运行时核心，再装本插件。路径带 `./` 前缀并用正斜杠（或绝对路径）。

### 3. 写 profile 配置（必做，否则 /bizbridge 无路由、任务无模型）

用 [`docs/cordis.patch.yml`](docs/cordis.patch.yml) 覆盖 `<DSH_HOME>/profiles/bizbridge/cordis.patch.yml`，至少确认：

- `webServer.host / port`（默认 `127.0.0.1:42731`；改端口就改这一行）
- **LLM 默认模型**（`agent-default-model` 行）与 **API Key**（放 `<DSH_HOME>/.credentials.yaml`，或启动环境变量）
- `biz.adminPasswordHash`（管理台登录用；**空 = 管理台不开放密码登录**）
- `biz.skillRepository.baseUrl`（可选；如 `http://127.0.0.1:8080/api/app/v1`）：启用管理台「从技能仓库导入」；**空 = 不启用**（默认）。也可在管理台「从技能仓库导入」面板顶部直接配置并保存（覆盖值存 SQLite，优先于 profile，可一键恢复 profile 默认）。只读 SkillRepository 对外 API，导入只生成内部草稿，不自动发布/生效
- `biz.speech.*`（可选）：语音转文字端点配置。先在插件管理页启用 DSH 官方可选插件「语音输入」（`@deepseek-ai/dsh-experimental-voice-input-bundle`）并按需准备好本地 SenseVoice 模型或云端凭据；端点默认开启、沿用 DSH 语音输入当前选择的 Provider/语言。无人值守部署可用 `providerId`（如 `sensevoice-local` / `deepseek-asr`）与 `language` 显式固定；上限/超时见 [`docs/config.md`](docs/config.md) §`biz.speech`

生成管理员密码哈希（把输出整行填进 `adminPasswordHash`）：

```bash
node -e "const c=require('node:crypto');const s=c.randomBytes(16);const h=c.scryptSync(process.argv[1],s,32);console.log('scrypt$'+s.toString('hex')+'$'+h.toString('hex'))" '你的密码'
```

样例里的 Office 段（`assetRoot`/`node`）与路径是示例，按本机改或先删掉。字段全量参考见 [`docs/config.md`](docs/config.md)。

### 4. 启动

```bash
dsh --profile bizbridge
```

启动日志出现 `activation rescue` 与 `activated` 即成功。它是独立进程，与 web/GUI 互不干扰。

### 5. 登记 client 并跑通

打开管理台 `http://127.0.0.1:42731/bizbridge/admin`，用第 3 步的密码登录：

1. **「工具」页**生成 RSA-2048 密钥对：公钥给插件登记，私钥自己保存（管理台不接收私钥）。
2. **「客户端」页**新建 client：`clientId` + 粘贴公钥 + scope（`stream` / `callback`）。

然后打开接入测试页 `http://127.0.0.1:42731/bizbridge/static/client.html`，填 clientId、私钥、基址，
跑一次 stream / callback；附件也在同页试（「添加附件」填 URI，或「填入本机示例」）。

> **未配任何 client 时**服务照常启动，但所有 API 返回 401、只有静态页可达（fail-closed），所以先跑起来是安全的。

> **批量 / 旧部署**：也可把公钥放进 `<runtime>/clients/`（`clients.json` + `<clientId>.pem`），
> 插件每 2s 扫描并**补录新增且未入库**的 client；已入库条目的 scope / 公钥以管理面为准。见 [`docs/config.md`](docs/config.md) §auth。

> **模型不止默认那两个？** 桥接 profile 是 headless，provider 目录按 profile 存：在 `dsh-web`
> （`--profile web`）里配的模型，桥接**每次启动会自动同步**过来（`models.syncFromProfile: web`）；
> 改完不想重启，就用管理台「工具」页的「立即同步模型配置」。只同步 provider 段，**默认模型不动**。
> 字段与两种模式见 [`docs/config.md`](docs/config.md) 的 `### models`。

## 目录速览

```text
.                            # 本仓库根（= 插件源码根）
├─ src/                      # 插件源码（runtime 入口 src/index.ts；GUI 面板入口 src/panel.ts）
├─ admin-ui/                 # 管理台前端（独立 React + antd + Vite 工程，产物 public/static/admin/）
├─ client.js                 # 浏览器半边：Plugins 页里的「业务桥接服务」面板（手写，不过构建）
├─ locale/                   # 面板文案（zh.json / en.json）
├─ tests/                    # 单元测试（零依赖，npm test）
├─ docs/                     # 用户文档（本 README 之外都在这）
├─ release/                  # 发布产物（dsh-biz-bridge-<version>.tgz + CHANGELOG）
├─ capabilities/             # 能力源（一能力一包；不随 tgz 分发）
├─ tools/bundle/             # 便携部署包构建器（Node+DSH+pnpm+nginx+插件）
├─ tools/context-test-server/ # 上下文拓展接口联调用的测试 MCP Server（test-only，不随 tgz 分发）
├─ scripts/                  # 发布 / 管理台构建 / 能力发布脚本
├─ public/static/            # 随插件分发的静态页（接入测试页）与管理台产物
├─ dist/                     # 便携包输出（gitignore）
└─ lib/                      # 服务端构建产物（gitignore，随 tgz 分发）
```

## GUI 面板与托管的服务进程

插件装在两个 profile 里：GUI 的 profile（桌面 `desktop` / web 的 `web`）拿到的是**面板**，
独立的 `bizbridge` profile 跑**服务进程**。面板只通过 `/bizbridge/panel/*` 监控与启停服务，
不直接读写业务库；服务进程 detached 启动，GUI 退出不影响它继续跑。

- **数据根**：`<DSH_HOME>/dsh-biz-bridge-home/runtime`。`runtime.path` 默认写
  `!!js "dshHomePath('dsh-biz-bridge-home', 'runtime')"`，跟随 `DSH_HOME`，与进程 cwd 无关。
- **同 home 单实例**：面板从本 home 的实例流水取最近一条 `started`，pid 存活且
  `/bizbridge/health` 的 pid 自证一致后才认作「本实例」；多开的面板都能看到同一个服务。
- **外部实例**：端口被**另一个 `DSH_HOME`** 的桥接占着时，面板只显示「外部实例」并允许看日志，
  **不接管、不启停**；先停掉那个实例，或把服务端口改成其它值。

> **目标机器不能预装 Node / DSH 时**：用 [`tools/bundle/`](tools/bundle/README.md) 生成
> **自带运行时**（Node + DSH + pnpm + nginx）的便携包 —— 解压即可跑，上述流程在包内等价。
> 该产物体积数百 MB，由使用者在本机生成，**不进本仓库**。

## 详细文档（子文档）

| 想看什么 | 去哪 |
|----------|------|
| 源码构建、测试、开发调试、发布自检 | [`docs/building.md`](docs/building.md) |
| 配置字段、部署步骤、数据根、FAQ | [`docs/config.md`](docs/config.md) |
| HTTP 接入：签名协议、接口定义、错误码 | [`docs/api.md`](docs/api.md) |
| 安全边界：插件负责什么、不负责什么 | [`docs/security.md`](docs/security.md) |
| 能力平台：能力包结构、SDK 三层、发布脚本 | [`capabilities/README.md`](capabilities/README.md) |
| 生成便携部署包（自带 Node/DSH/pnpm/nginx） | [`tools/bundle/README.md`](tools/bundle/README.md) |
| 上下文测试服务（业务系统接入联调、场景与异常端点） | [`tools/context-test-server/README.md`](tools/context-test-server/README.md) |
| 配置样例（直接复制到 profile 使用） | [`docs/cordis.patch.yml`](docs/cordis.patch.yml) |
| 插件详情（插件页展示的中文说明；英文同目录 plugin.en.md） | [`docs/plugin.zh.md`](docs/plugin.zh.md) |
| 版本历史与发布说明 | [`release/CHANGELOG.md`](release/CHANGELOG.md) |

## 社区市场上架

暂不上架 DSH 插件社区市场：待 0.2.X 系列接口与能力平台稳定后再评估。当前分发方式为 GitHub 仓库源码、`npm pack` 生成的 tgz 与自带运行时的便携包（见 [`tools/bundle/README.md`](tools/bundle/README.md)）；上架计划变更时会在此同步。

## License

MIT
