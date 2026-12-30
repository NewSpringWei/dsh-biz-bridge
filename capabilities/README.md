# 能力源（capabilities）

本目录是**能力的源**：一个能力一个包，包内是它的元数据、提示词和浏览器端 SDK 源码。

桥接系统运行时只认识**实例**：SQLite 里的 `biz_capability` / `biz_capability_version` /
`biz_artifact` / `biz_prompt`。源在这里统一管理，发布后成为运行时实例——所以升级、回滚、
换提示词都从本目录发起，而不是直接改数据库。

能力源**不随插件 tgz 分发**，也不参与插件构建（`package.json` 的 `files` 白名单不含本目录）。
私有文档（`plugins/dsh-biz-bridge/docs`）与 POC 可以引用本目录；本目录不引用私有内容，保持开源可独立使用。

## 一个能力包

```
capabilities/
├── README.md                      # 本文件
├── form-mate/                     # 能力包：一个目录 = 一个能力
│   ├── capability.json            # 元数据：slug / 名称 / 认证模式 / 版本 / 构建入口
│   ├── README.md                  # 接入文档（给业务系统看）
│   ├── SKILL.md                   # 静态系统指令：通用 Skill 协议（YAML frontmatter + Markdown 正文）
│   ├── prompt/
│   │   └── user.md                # 运行期用户模板：{{bizId}} / {{payload}} 渲染（bridge 私有）
│   └── sdk/                       # 浏览器端源码与构建（三层结构）
│       ├── src/index.js           #   装配点：读 script data 与钩子，装配并挂载实例
│       ├── src/protocol/          #   协议层：BFF 组包 / SSE / 上传 / 错误码，不含 UI
│       ├── src/capability/        #   能力层：端口契约 + 七阶段管道 + 能力 profile
│       ├── src/render/            #   渲染层：Shadow DOM 触发器与面板，文案由 profile 注入
│       ├── src/shared/            #   层间共享：错误类型与常量
│       ├── build.mjs              #   esbuild 打包成 IIFE 单文件
│       └── dist/sdk.js            #   产物（gitignore，构建产生）
└── demo/                          # 演示站（节点进程，见 demo/README.md）
```

能力包内的目录按需增加：脚本工具、MCP server 配置、RAG 素材、静态资源都可以放在
能力目录下，按包自身的方式组织。**包里有什么，能力就能做什么**——发布脚本只认识 `capability.json`
声明的构建入口、`SKILL.md` 与运行期用户模板。

## 发布

```bash
node scripts/publish-capability.mjs --slug form-mate
```

一步完成：读能力包 → 构建 SDK → 登录管理 API → 确保能力存在并对齐元数据 → 上传制品 →
保存并发布提示词 → 发布能力版本（记录制品 / 提示词两个版本指针）。

常用参数：

| 参数 | 说明 |
|---|---|
| `--slug <slug>` | 能力包目录名，必填 |
| `--version <版本>` | 同时覆盖能力 / 制品 / 提示词三个版本 |
| `--capability-version` / `--artifact-version` / `--prompt-version` | 分别指定版本 |
| `--bridge <url>` | 桥接地址，默认 `http://127.0.0.1:42731` |
| `--password <密码>` | 管理 API 密码，默认 `bridge-admin` |
| `--skip-build` / `--skip-artifact` / `--skip-prompt` | 跳过对应步骤（只补某一步时用） |
| `--dry-run` | 只打印计划，不发请求 |

缺省版本取 `capability.json` 的 `versions` 字段——它记录「当前已发布」的那一组版本；
发布新版本时用 `--version` 显式指定，发布成功后再把 `versions` 更新为这一组。

> 提示词模板采用通用 Skill 协议：`SKILL.md`（YAML frontmatter 至少含 `name` / `description`，后接
> Markdown 正文）原样保存为 `biz_prompt.skill_md`；运行时系统指令取 frontmatter 之后的正文，正文内
> 的 `{{...}}` 保持字面量、不做变量渲染。运行期 `user_template` 独立保存并渲染 `{{bizId}}` / `{{payload}}`
> 等变量，与 `SKILL.md` 同属一个提示词版本。
> 提示词模板分**草稿 / 已发布 / 生效**三态：脚本对草稿执行保存/更新后发布并设为生效；
> **已发布**模板内容冻结、不能再改（重复发布会提示已是发布态并跳过），要改提示词需给新的
> `--prompt-version`（或 `--version`）发一个新模板版本。SDK 制品同样按版本落盘；
> 指纹是桥接内部机制：桥接下发 sdk.js 时注入当前制品指纹，旧指纹访问会收到
> `x-sdk-stale: 1` 触发页面重拉。业务页面不感知指纹。

### 发布产物落点

| 落点 | 内容 |
|---|---|
| SQLite `<runtime>/data/dsh-biz-bridge.db` | `biz_capability`（能力元数据）、`biz_capability_version`（已发布版本指针：制品 + 提示词）、`biz_artifact`（SDK 制品元数据，含指纹）、`biz_prompt`（提示词草稿 / 已发布 / 生效） |
| `<runtime>/capabilities/<slug>/<version>/sdk.js` | SDK 制品原文；桥接按 slug 下发时注入当前指纹 |

升级与回滚都通过「发新版本 → 移动版本指针」完成，不直接改库。

页面引入 SDK **不需要**指纹（由桥接下发时注入）：

```html
<script src="https://<桥接地址>/bizbridge/cap/<client>/form-mate/sdk.js"></script>
```

> 指纹只存在于桥接与 SDK 内部：页面不需要 `?fp=`，业务后端也不会收到它。
> 旧页面仍带 `?fp=` 时兼容；与当前已发布制品不符时返回 200 + `x-sdk-stale: 1`
> （自愈重拉脚本，SDK 触发页面重拉）；chat / upload 携带不符指纹才返回
> 403 `E_SDK_FINGERPRINT_MISMATCH`。

## 接入授权（authorize）

能力可配置两种接入鉴权模式（`authMode`）：`authorize`（缺省）与 `rsa`。

- `authorize`：SDK 调用 `/chat`、`/speech` 前，桥接先向 client 的 `authorize_url` 发起**阻断式确认**，通过才继续。`/upload` 只暂存附件字节，不做 authorize；附件在随后的 `/chat` 中被模型消费前经 authorize。
- `rsa`：跳过浏览器确认，沿用 RSA 签名链路（服务端调用）。

确认请求为 `POST`（JSON），体含 `clientId`、`capability`（`slug` / `name`）、`sessionId`、`bizId` 与 `credentials`；`credentials` 只透传 `cookie`、`authorization` 及非内部 `x-*` 头（`x-client-id`、`x-timestamp`、`x-nonce`、`x-signature`、`x-file-name`、`x-sdk-fingerprint`、`x-sdk-version` 属桥接内部头，不转发；`cookie` 中的 `bizbridge_admin` 管理台会话与 `x-bridge-request-id` 亦剥离），不落日志 / 审计 / 数据库。响应只认 `{"ok": true}`；`reason` 仅用于日志与审计。确认请求**不跟随 HTTP 重定向**（3xx 按拒绝处理）。

- `client.authorize_url` 为空 → 一律拒绝。
- 超时由 `biz.authorizeTimeoutMs` 控制，缺省 `5000` ms。
- 网络错误 / 超时 / 非 2xx / JSON 非法 / `ok !== true` → 一律 `403 E_AUTHORIZE_DENIED`，并记审计 `authorize.deny`（放行记 `authorize.ok`）。
- 当前**不做** `authorize_url` 的出站 host 校验（内网地址同样会请求），需在网络层限制可达范围。

能力通道直传附件（`/upload`）只做进程内暂存：单 client 最多 64 MiB、全局最多 256 MiB、最多 200 条、TTL 30 分钟；超限由桥接直接拒绝（413），不额外要求业务 authorize。

细节见 [`../docs/security.md`](../docs/security.md)。

## 语音转文字（基础服务，在能力 SDK 内使用）

语音转文字是 bridge 的平台基础服务，**不是能力、不单独发布 SDK/制品、也不出现在能力列表里**。它由 DSH「语音输入」插件提供识别服务（本地 SenseVoice 或云端 DeepSeek ASR），由 `biz.speech` 配置开关、音频上限、超时与可选 Provider/语言；固定 API `POST /bizbridge/api/v1/speech/transcribe`（RSA 签名）供业务系统后端在调用 `/stream` / `/callback` 前使用（见 [`../docs/api.md`](../docs/api.md) §18）。

需要页内语音输入的能力 SDK（如 `form-mate`）使用能力域的 BFF 入口：

`POST /bizbridge/cap/<client>/<slug>/speech`

- 鉴权与 `/chat` 同口径：能力已发布且启用、client 启用、能力已分配（grant）、SDK 指纹匹配，并经业务 `authorize` 确认；`authorize` 不通过返回 403 `E_AUTHORIZE_DENIED`。
- 请求 JSON：`bff/req/1` 外层（`version` / `sessionId` / `bizId` / `sdkFingerprint`，可选 `clientId`）+ `audio`（标准 base64 的 16 kHz 单声道 PCM16 WAV）；不需要 `prompt`/`text`/`attachments`。
- 响应 200：`{ text, audioSeconds, inferenceSeconds, provider }`；不建任务、不写会话、不落盘音频、不触发模型。错误码沿用固定转写接口的 `E_SPEECH_*`（400/429/502/503/504），鉴权错误沿用能力通道错误码。
- 该入口与固定接口共用同一个 `SpeechTranscriber` 与 `biz.speech` 配置；不要在 SDK 中调用固定 API（浏览器不应持有 RSA 私钥）。
- SDK 的麦克风按钮负责录音（`getUserMedia`，要求 HTTPS 或 localhost）、把采样转成规范 WAV（16 kHz、单声道、PCM16）并调用该入口；识别文字插回输入框供用户编辑，用户确认后再照常走 `/chat`（文字 + 附件）。音频不落盘、不进入对话历史。
- 每个能力 SDK 源码是复制式独立的（见下方「三条原则」），因此需要语音的能力在自己的 SDK 中实现麦克风按钮与调用（可从 `form-mate` SDK 复制示例）；语音转写本身不为每个能力单独定义。

## 三条原则

1. **SDK 可有可无**。能力可以只提供 RSA 接口（服务端调 `/bizbridge/api/v1/callback`），不需要浏览器端代码。
2. **一旦有，就独享**。一个 SDK 只服务一个能力，产物一对一。
3. **可以拿走一份，不能完全复用**。SDK 源码随能力包走，复制到新能力后各自演化；禁止多个能力 `import` 同一份产物或同一份源码。

## 为什么复制而不是共享

共享同一份 SDK 源码意味着改动会同时打到所有能力：A 能力升级了流式解析，B 能力的产物行为跟着变，回归成本落在谁身上都不公平。
复制的代价是重复——但重复是**显式**的，升级哪个能力由人决定。

## SDK 三层结构

每个能力的 SDK 按职责分三层，层间只通过端口（接口）交互：

| 层 | 目录 | 职责 | 依赖方向 |
|---|---|---|---|
| 协议层 | `sdk/src/protocol/` | BFF 请求组包、SSE 解析、附件上传、错误码映射 | 无（纯协议） |
| 能力层 | `sdk/src/capability/` | 端口契约、七阶段管道（intake→assemble→submit→receive→parse→present→apply）、能力 profile | 只依赖端口定义，不 import 协议层/渲染层 |
| 渲染层 | `sdk/src/render/` | 触发器、对话面板、附件条、状态（Shadow DOM 隔离） | 无（只接收 labels 与回调） |

`src/index.js` 是装配点：解析 script 地址与 `data-*`、读取全局钩子、创建协议与渲染适配器、注入能力层，
最后挂到 `window`。协议层与渲染层互不 import；换协议或换 UI 不影响能力语义。

## 隔离点

即使同一个页面上挂了两个能力的 SDK，也必须互不影响：

| 共享点 | 做法 |
|---|---|
| 全局命名空间 | 每个能力用独立名（如 `window.__bb_formMate`），不共用 `window.BizBridge` |
| Shadow DOM | 每个实例自建 host，`data-bizbridge` 带 slug |
| 存储键 | 若用到位置记忆等状态，键名带 slug |
| 请求 | 各自打到自己的 `/bizbridge/cap/<client>/<slug>/chat` 与 `/upload` |

## 分支队列（内核演进）

主干是「点按钮 → 流式出字」，之后按这条队列逐步加。

| 编号 | 内容 | 状态 |
|---|---|---|
| — | 主干 v0 + 附件直传（`data-upload-mode="bridge"`，不经业务后端） | 已落地（form-mate 2.15.0） |
| B1 | 回填钩子：`getContext` 取上下文、`applyResult` 回填、返回 false 阻断、异常隔离 | 已落地（form-mate 真机 9/9） |
| B2 | 面板：消息流、输入框、停止 | 已落地（form-mate 2.15+） |
| B3 | 中止 + 超时 + 重试 | 待做 |
| B4 | 错误细分与文案 | 待做 |
| B5 | 主题 / 进度 / 无障碍 | 待做 |
| B6 | SPA 重扫 + 多实例 | 待做 |
| B7 | `.d.ts` + 制品模板 + 示例页 | 待做 |
| B8 | debug 与脱敏 | 待做 |

## 回填能力（B1）

内核接受 `hooks: { getContext?, applyResult? }`，业务侧通过全局 `window.__bbFormMateHooks` 或 `setHooks()` 注册：

- `getContext()` 在组包前调用，返回值作为 `payload`（显式 `send({ payload })` 时以显式值为准）；抛错则**不发请求**，报 `E_HOOK_FAILED`
- `applyResult(text, { taskId })` 在 `done` 前调用，返回值决定面板提示：`false` → 「未应用到页面」、字符串或 `{note}` → 该文案、其它 → 「已应用到页面」；抛错只提示失败，**本次仍算成功**
- 面板下方灰条显示这条 note；`done` 事件载荷带 `applied`（`{ ok, note }`）

契约细节见 `form-mate/README.md` 的「回填：两个钩子」一节。
