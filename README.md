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

**业务能力平台（P4）**：把「能力」作为可发布单元接入——能力包（`capabilities/`）里的元数据、提示词与浏览器端 SDK 源码，经发布脚本落到 SQLite 与 `runtime/capabilities/` 制品目录；业务方经 `/bizbridge/cap/<client>/<slug>/chat|upload` 调用（浏览器 SDK 直传附件，不经业务后端）。提示词模板分**草稿 / 已发布 / 生效**三态：已发布内容冻结、修改须另存新草稿，生效指针只能指向已发布版本；SDK 制品独立版本轴，并由桥接在下发 sdk.js 时按 sha256 指纹锁定（业务页面无感，不需要传指纹）。管理台 `/bizbridge/admin` 管理能力、模板、制品与客户端分配，另有审计与 token 用量。细节见 [`capabilities/README.md`](capabilities/README.md)。

- **当前版本**：`0.2.0`（源码；`release/` 下的 tgz 同为 0.2.0，源码改动后需 `pnpm build && npm run release` 重新生成）
- **一个包两种角色**（P1 起）：主入口 `.` 是 GUI 里的轻量面板（`lib/panel.mjs`，不建目录、不开库、不起进程）；`./runtime` 是业务桥接服务本体（`lib/index.mjs`，在 `bizbridge` profile 里跑）。随包 `cordis.patch.yml` 只声明面板行，runtime 行由目标 profile 的用户层补丁写入。
- **源码即仓库根**：完整插件工程即本目录，代码随便看、随便改。

## 目录速览

```
.                            # 本仓库根
├─ src/                      # 插件源码（runtime 入口 src/index.ts；GUI 面板入口 src/panel.ts）
├─ client.js                 # 浏览器半边：Plugins 页里的「业务桥接服务」面板（手写，不过构建）
├─ locale/                   # 面板文案（zh.json / en.json）
├─ tests/                    # 单元测试（零依赖，npm test 即可跑）
├─ docs/                     # 用户文档（本 README 之外都在这）
│   ├─ building.md           #   源码构建、测试、开发调试
│   ├─ config.md             #   配置与部署（字段参考 + 部署步骤 + FAQ）
│   ├─ api.md                #   HTTP 接入（签名协议 + 接口定义 + 错误码）
│   ├─ security.md           #   安全边界（插件负责什么 / 不负责什么 + 部署建议）
│   ├─ plugin.zh.md          #   插件详情（插件页展示的中文说明；同目录 plugin.en.md 为英文版）
│   └─ cordis.patch.yml      #   配置样例（直接复制到 profile 使用）
├─ release/                  # 发布产物（dsh-biz-bridge-0.2.0.tgz + CHANGELOG）
├─ capabilities/             # 能力源（一能力一包：元数据 / 提示词 / 浏览器 SDK 源码；不随 tgz 分发）
├─ tools/bundle/             # 便携部署包构建器（把 Node+DSH+pnpm+本插件打成可带走的目录）
└─ public/static/            # 随插件分发的参考工具页（管理员/接入测试/密钥工具；接入测试页含附件双向操作）
```

## 快速开始（clone 之后）

**准备**：Node `^22.19.0 || >=24.0.0`（DSH 的引擎要求）；一台装有 DSH 的机器（有 `dsh`
命令即可，本插件的普通用法不需要 web/GUI，装好 DSH 的同一环境就行）。

**第一步 · 拿到安装包**（二选一）

```bash
# A. 直接用仓库随附的发布包
ls release/dsh-biz-bridge-0.2.0.tgz

# B. 或自己从源码构建（产物同样写到 release/）
pnpm install
pnpm build        # 管理台前端需先装依赖（首次）：npm install --prefix admin-ui
npm run release   # 前提与产物说明见 docs/building.md
```

**第二步 · 建独立 profile 并安装**（只做一次；会先自动带上 `@deepseek-ai/dsh-base`
运行时核心，再装本插件）

```bash
dsh plugin --profile bizbridge add ./release/dsh-biz-bridge-0.2.0.tgz
```

**第三步 · 启动**

```bash
dsh --profile bizbridge
```

启动日志出现 `activation rescue` 与 `activated` 即成功。

**第四步 · 配业务方 client 公钥（改完即时生效，无需重启）**

公钥表在插件数据根下（普通安装与便携包都跟随各自的 `DSH_HOME`）：

```
<DSH_HOME>/dsh-biz-bridge-home/runtime/clients/
├─ clients.json          [{ "clientId": "...", "scope": [...], "enabled": true }]
└─ <clientId>.pem        该 client 的公钥（整段原文）
```

公钥从哪来：打开 `http://127.0.0.1:42731/bizbridge/static/utils.html`（工具页**无需认证**；密钥对在浏览器
本地生成、不上传；该页另一个按钮「立即同步模型配置」会向本机发一次同步请求）生成密钥对，把它给出的
**公钥**存成 `<DSH_HOME>/dsh-biz-bridge-home/runtime/clients/<clientId>.pem`，并在同目录 `clients.json` 里登记一行。

未配任何 client 时服务照常启动，但**所有 API 请求返回 401、只有静态页可达**（fail-closed），
所以先跑起来是安全的。

**第五步 · 跑通一次**

用接入测试页 `http://127.0.0.1:42731/bizbridge/static/client.html`
跑一次 stream / callback。附件也能在这页直接试：表单里「添加附件」填 URI，
或点「填入本机示例」用插件自己的静态页当 file 附件；入站回执与产物清单都带「下载」按钮
（走签名下载接口）。

> **模型不止默认那两个？** 桥接 profile 是 headless，provider 目录按 profile 存：在 `dsh-web`
> （`--profile web`）里配的模型，桥接**每次启动会自动同步**过来（`models.syncFromProfile: web`）；
> 改完不想重启，就用工具页的「立即同步模型配置」。只同步 provider 段，**默认模型不动**。
> 字段与两种模式（跟随 web / 自己显式配）见 [`docs/config.md`](docs/config.md) 的 `### models`。

> 字段与降级语义（解析失败保留上一份、`enabled:false` 即停用）见
> [`docs/config.md`](docs/config.md) 的 §auth。

> 常规用法就是上面这条独立进程路径：它和你的 web/GUI 互不干扰，改/重启它都不会
> 中断正在跑的 web 会话。把插件并入其它 profile 只是开发联调的可选路径，细节见
> [`docs/config.md`](docs/config.md)。

## GUI 面板与托管的服务进程

插件装在两个 profile 里：GUI 的 profile（桌面 `desktop` / web 的 `web`）拿到的是**面板**，
独立的 `bizbridge` profile 跑**服务进程**。面板只通过 `/bizbridge/panel/*` 监控与启停服务，
不直接读写业务库；服务进程 detached 启动，GUI 退出不影响它继续跑。

- **数据根**：`<DSH_HOME>/dsh-biz-bridge-home/runtime`。`runtime.path` 默认写
  `!!js "dshHomePath('dsh-biz-bridge-home', 'runtime')"`，跟随 `DSH_HOME`，与进程 cwd 无关；
  换 home 或整目录搬移后，实例流水与制品仍能对上。
- **同 home 单实例**：面板从本 home 的实例流水取最近一条 `started`，pid 存活且
  `/bizbridge/health` 的 pid 自证一致后才认作「本实例」；多开的面板都能看到同一个服务。
- **外部实例**：端口被**另一个 `DSH_HOME`** 的桥接占着时，面板只显示「外部实例」并允许看日志，
  **不接管、不启停**（没有它的 uid/issuedAt，无法为它签名 shutdown）。先停掉那个实例，
  或在面板里把服务端口改成其它值（外部实例占用时端口可改）。

> **目标机器不能预装 Node / DSH 时**：用 [`tools/bundle/`](tools/bundle/README.md) 生成一个
> **自带运行时**（Node + DSH + pnpm）的便携包 —— 目标机器解压即可跑，上述流程在包内等价。
> 该产物体积数百 MB，由使用者在本机生成，**不进本仓库**。

## 详细文档（子文档）

| 想看什么 | 去哪 |
|----------|------|
| 源码构建、测试、开发调试 | [`docs/building.md`](docs/building.md) |
| 生成便携部署包（自带 Node/DSH/pnpm） | [`tools/bundle/README.md`](tools/bundle/README.md) |
| 配置与部署（字段参考 + 部署步骤 + FAQ） | [`docs/config.md`](docs/config.md) |
| HTTP 接入：签名协议、接口定义、错误码 | [`docs/api.md`](docs/api.md) |
| 安全边界：插件负责什么、不负责什么 | [`docs/security.md`](docs/security.md) |
| 能力平台：能力包结构、SDK 三层、发布脚本 | [`capabilities/README.md`](capabilities/README.md) |
| 配置样例（直接复制到 profile 使用） | [`docs/cordis.patch.yml`](docs/cordis.patch.yml) |
| 版本历史与发布说明 | [`release/CHANGELOG.md`](release/CHANGELOG.md) |

## 社区市场上架

暂不上架 DSH 插件社区市场：待 0.2.X 系列接口与能力平台稳定后再评估。当前分发方式为 GitHub 仓库源码、`npm pack` 生成的 tgz 与自带运行时的便携包（见 [`tools/bundle/README.md`](tools/bundle/README.md)）；上架计划变更时会在此同步。

## License

MIT
