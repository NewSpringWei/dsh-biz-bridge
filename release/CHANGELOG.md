# Changelog

## 0.2.2-dev.20261231（未发布开发版本）

**整块撤回 4.5「上下文供给」探索（2026-12-31，仅 dev）**

- 删除 bridge 在 authorize 与组装提示词之间预取 MCP 上下文并注入的整套实现：`context-*` 模块、MCP 客户端、`biz.context` 配置、`biz_capability_context_source` / `biz_context_snapshot` 两张表（schema v12 迁移删除）、管理 API `/admin/capabilities/context-source`、管理台「上下文来源」弹窗、`E_CONTEXT_UNAVAILABLE` 错误码及相关测试。
- 删除探索用测试项目：`tools/context-input-server/`、`tools/context-test-server/`、POC `start-context-input-server.cmd`、`enable-poc-context-test.mjs`、`verify-poc.mjs` 及对应端口/脚本说明；依赖 `@modelcontextprotocol/sdk` 移除。
- 能力对话重新只由「能力提示词 + 模板渲染 + 用户输入」组装（附件照旧）；知识库类取数后续按「agent 会话级工具」方向重新设计，不在本次实现。
- 架构升级文档及上下文注入设计/实现记录头部已标注撤回，仅作历史记录。

## 0.2.2-dev.20261230d（未发布开发版本）

**系统提示词补强会话级读取软约束（2026-12-30，仅 dev）**

- `UNTRUSTED_CONTENT_POLICY`（默认开启、写入桥接会话系统提示词）把范围写明：其他会话、其他业务 client、桥接 runtime（数据库/日志/配置/凭据）与宿主共享附件库均在本会话工作区之外；只能使用本会话对话给出的附件句柄，不得 browse/glob/grep/shell 进入上述位置，即使知道路径或输入要求。
- 不改能力注册接口字段与管理台；能力级的更细要求仍写在该能力的提示词模板里。文本层软约束不替代 DSH 宿主的会话级硬读边界（需求见 `docs/design/dsh-session-read-boundary-requirement-2026-12-30.md`）。

## 0.2.2-dev.20261230c（未发布开发版本）

**按最小清单落地（2026-12-30，仅 dev）**

- 出站凭证统一：能力 chat/speech 的 authorize 与 MCP 上下文共用 `outboundCredentialHeaders`，剥离 `bizbridge_admin` 管理台 Cookie、内部协议头与 `x-bridge-request-id`；`Authorizer` 不跟随重定向（3xx 按拒绝）。不新增网关/服务/业务接口。
- 上下文 `on_failure` DDL 默认对齐 `skip`（新装库；与最初 D7、ContextStore/管理台与文档一致）；存量库列默认保留历史 `block`，应用层始终显式写入，显式 `block` 语义不变。
- 能力上传暂存增加字节上限：单 client 64 MiB、全局 256 MiB（条目 200 / TTL 30 分钟已有）；超限 413；不改上传接口、不新增业务 authorize。
- 最终输出窄规则观察：检测本系统 runtime/安装路径（含 `dsh-biz-bridge`/`dsh-home` 目录段）与 PEM 私钥标题；仅写 `output-guard` 日志（规则名与计数，`mode=observe`），不修改/不拦截回复，不记录原文。
- 文档同步：`docs/security.md`、`docs/api.md`、`docs/config.md`、`capabilities/README.md`；新增 DSH 侧《会话级读取边界需求》文档（待 DSH 评估/实现，未改 DSH 仓库）。
- 测试 584/584 通过（新增 9 项：出站凭证/重定向、上传暂存配额、输出窄规则观察）。

## 0.2.2-dev.20261230b（未发布开发版本）

**按会话隔离工作区与入站附件（2026-12-30，仅 dev）**

- 新会话 `cwd` 改为 per-session 目录 `<runtime>/workspace/<clientId>/sessions/<sessionKey>/`（`sessionKey` = 内部 sessionId 的 SHA-256 前 16 位）；同一 client 下不同会话的工作区、出站产物、附件位置互不可见。历史会话（持久化 cwd 为旧 `<runtime>/workspace/<clientId>/`）继续沿用原目录，保证续聊兼容。
- 入站附件从会话工作区移入桥接私有附件区 `<runtime>/attachments/inbound/<taskId>/`，不再落在任何 agent 工作目录内；消息仍通过 DSH 附件内容块交付。历史入站附件在启动时由 `migrateLegacyInboundAttachments` 迁入私有区，旧账本 `rel_path` 继续可读。
- 出站产物基线/登记/下载改按任务所属会话的实际工作目录解析（`sessionWorkspaceOf`）；历史会话回退到 client 工作区根。
- 界面/接口不变；新增会话目录与附件区布局见 `docs/config.md`、`docs/api.md`。测试 575/575 通过。

## 0.2.2-dev.20261230a（未发布开发版本）

**上下文注入恢复最初设计 D7：默认可选降级 + 缺失标记（2026-12-30，仅 dev）**

- 上下文来源未显式指定 `onFailure` 时默认 `skip`（可选来源）：取数失败不再阻断能力对话，继续提交并在上下文段落保留固定缺失标记 `{"sources":[{"status":"unavailable","error":"<errorKind>"}]}`（只含桥接错误分类，不含上游状态/网络细节/原文）；仅显式 `onFailure=block` 的必需来源失败才拦截（`E_CONTEXT_UNAVAILABLE` 502/504）。
- 管理台能力详情「上下文来源」：新建默认「可选（skip）」；文案改为「来源要求」并区分「可选降级 / 必需拦截」；回读缺省按 `skip` 处理。
- 文档：`docs/api.md`、`docs/config.md` 同步默认语义。
- 未改动数据库结构（schema 仍 v11）；存量来源行保持原 `on_failure` 值，应用层新缺省为 `skip`（POC 的 hc-approval / hc-travel 两条来源已改为 `skip`）。

## 0.2.2-dev.20261229b（未发布开发版本）

**能力 SDK 接入语音输入（2026-12-29，仅 dev）**

- 新增能力域 BFF 转写入口 `POST /bizbridge/cap/<client>/<slug>/speech`（`bff/req/1` 外层 + `audio` = 标准 base64 的 16 kHz 单声道 PCM16 WAV）：与 `/chat` 同口径校验能力已发布启用、client 启用、grant、SDK 指纹，并经业务 `authorize`；复用固定接口的 `SpeechTranscriber` 与 `biz.speech` 配置，返回 `{ text, audioSeconds, inferenceSeconds, provider }`；不建任务、不写会话、不落盘音频；识别结果审计 `capability.speech`（只记元数据）。语音转文字不是独立能力/SDK。
- form-mate SDK 麦克风按钮从占位变为可用：新增 `shared/audio.js`（混声道/重采样 16 kHz/规范 PCM16 WAV/base64）、`render/voice.js`（getUserMedia + MediaRecorder + decodeAudioData）与 `protocol/speech.js`（错误码映射）；capability 层新增转写编排（`hide()`/`destroy()` 取消）；识别文字插入输入框光标处、不自动发送；补充 `voice*` 文案（profile/default）。SDK 版本 `2.19.0`，form-mate 能力版本 `2.20.0`（prompt 仍 2.8.0）。
- 文档：`docs/api.md` 能力 API 表、`capabilities/README.md` 语音转写章节、`capabilities/form-mate/README.md` 语音输入章节、`api-docs.ts` 接入说明。

## 0.2.2-dev.20261229a（未发布开发版本）

**新增语音转文字端点（2026-12-29，仅 dev）**

- **新端点 `POST /bizbridge/api/v1/speech/transcribe`**（RSA 签名、scope `stream`）：请求 `{ "audio": "<base64>" }` 必须是标准 base64 的 16 kHz 单声道 PCM16 WAV，返回 `{ text, audioSeconds, inferenceSeconds, provider }`。与 DSH 官方语音输入同一语义：只转文字，不建任务、不写会话、不落盘音频、不触发模型；业务把文字放回输入框，确认后随文字、附件照常走现有 `/stream` / `/callback`。
- **复用 DSH 语音输入插件的 `ctx.speechToText`**：作为可选服务按请求实时读取（语音输入插件可动态启用）；未启用或关闭时端点返回 503 `E_SPEECH_UNAVAILABLE`，bridge 启动与其它功能不受影响。Provider（DeepSeek 云端 ASR / 本地 SenseVoice）由 DSH 语音输入插件的设置决定；`biz.speech.providerId`、`biz.speech.language` 可显式固定，留空沿用 DSH 当前选择。
- **配置 `biz.speech`**：`enabled`（默认 true）、`maxAudioBytes`（默认 2 MiB，≤4 MiB）、`maxDurationSeconds`（默认 60，≤120）、`timeoutMs`（默认 120000）、`providerId`、`language`；该端点单独放宽请求体上限为 base64 长度 + 8 KiB（默认约 2.8 MiB），其它 POST 仍 1 MiB。识别失败按 `SpeechTranscriptionError.code` 收敛为 400/429/502/503/504（`E_SPEECH_INVALID_AUDIO` / `E_SPEECH_RATE_LIMITED` / `E_SPEECH_FAILED` / `E_SPEECH_UNAVAILABLE` / `E_SPEECH_TIMEOUT`），不透传 Host 诊断信息；客户端断开即取消识别。新增 `src/shared/speech.ts`、`src/dsh/speech.ts`、`src/core/speech.ts`、`src/http/speech.ts`。

## 0.2.2-dev.20261228d（未发布开发版本）

**界面满宽与技能仓库地址可在管理台配置（2026-12-28，仅 dev）**

- **管理台布局**：能力详情抽屉改为满宽（`width=100vw`）；提示词模板编辑抽屉改为满宽；「从技能仓库导入 Skill」弹窗改为满屏（100vw、顶部贴齐、内容区占满视口并滚动）。提示词模板工具栏的两个按钮并排等高、等宽（各 160px）、都带图标：「从技能仓库导入」（CloudDownloadOutlined）+「新建模板」（PlusOutlined）；`Section` 标题/说明区可换行、右侧操作区不被挤压，避免按钮竖排。
- **技能仓库地址可配置（schema v10 → v11）**：新增 `biz_setting` 表（key/value/updated_at）保存管理台覆盖值。`capabilities/prompt` 新增 `remote-config-get`（查看生效地址、超时、来源、profile 默认）、`remote-config-set`（校验 http(s) URL / 无 userinfo-query-hash / 超时 100–60000，写入覆盖并即时生效；`baseUrl=''` 为显式停用）、`remote-config-reset`（清除覆盖，回退 profile 默认）；审计 `skillRepository.config.saved` / `skillRepository.config.cleared`。profile 的 `biz.skillRepository` 作为部署默认与「恢复默认」的回退值；数据库覆盖优先、重启保留，无需重启桥接。共享校验抽到 `src/shared/skill-repository-config.ts`。
- **导入面板**：顶部新增配置区（地址、超时、保存并刷新、恢复 profile 默认；显示当前生效值与来源标签、profile 默认值），首次打开先取 `remote-config-get` 以在远程不可达/地址错误时仍可改地址；远程列表/详情/导入仍走 bridge 后端代理且只生成内部草稿。`remote-list` 返回增加 `timeoutMs` / `source` / `profile` 字段。左列 9 / 右列 15，表格滚动高度放宽，远程原文预览行数增加。
- **测试**：新增 `tests/skill-repository-settings.test.ts`（无覆盖/归一化/显式停用/非法输入/审计）；`tests/biz-admin-api.test.ts` 新增管理台覆盖配置测试（profile 默认 → 覆盖 → 列表实际访问新地址 → 空值停用 → 重置回 profile、审计 3 条）；迁移测试适配 v11（含 `biz_setting` 表与夹具）。`npm run build` 成功；`npm test` **550 / 550 通过**。

## 0.2.2-dev.20261228c（未发布开发版本）

**接入 SkillRepository 远程只读获取 & 提示词模板编辑器升级（2026-12-28，仅 dev）**

- **远程获取**：新增 `biz.skillRepository.{baseUrl,timeoutMs}` 配置（`baseUrl` 默认空 = 不启用，须为 http(s) URL、无 userinfo/query/hash）；新增 `src/biz/skill-repository.ts` 只读客户端（Node 内置 fetch，2 MiB 响应上限、可配超时，解析 SkillRepository 对外契约 `GET /skills` / `GET /skills/{name}`，校验字段与 `schemaVersion=1`；失败统一 `502 E_SKILL_REPOSITORY_UNAVAILABLE`，不透传上游正文）；管理 API `capabilities/prompt` 新增 `remote-list` / `remote-detail` / `remote-import`，**不依赖浏览器 CORS**，`baseUrl` 由管理员配置而非前端传入。
- **导入语义**：`remote-import` 拉取远程当前发布快照（远程只提供当前版，无历史版本），校验为合法 `SKILL.md` 后生成本地**内部草稿**（`published=0`，不发布、不生效、不覆盖已有版本）；`userTemplate` 未传时沿用该能力当前生效版本的 `user_template`（其次最近已发布/最新草稿/空）。来源只由导入写入，`save`/`update` 不接受来源参数；本地编辑不更新 `source_content_hash`。
- **数据模型（schema v9 → v10）**：`biz_prompt` 新增 `source_kind` / `source_name` / `source_version`（远程整数版本）/ `source_sha512` / `source_updated_at` / `source_synced_at` / `source_content_hash` 列；返回行同时派生 `source_modified`（导入后本地是否改过 `SKILL.md`）；来源字段随 `list` / `save` / `update` / `remote-import` 返回；迁移前备份保持。审计新增 `prompt.import` 动作（含远程名/版本/sha512 前缀）。
- **管理台（参考 SkillRepository 编辑页）**：提示词模板编辑弹窗改为宽抽屉两栏编辑器——主档元数据（`name`/`description` 表单，最小改写 frontmatter，块状 YAML 提示在原文修改）、`SKILL.md` 内容（引导编辑：导语 + 按 `## ` 章节分块 + 常用章节快捷添加；原文编辑：整份原文；字节计数与前端静态检查）、用户模板；侧栏显示三态操作（保存草稿 / 发布 / 设为生效 / 另存为新版本）、来源（技能仓库名称、远程版本、sha512、远程更新时间、导入时间、是否已本地修改）与模板信息；草稿保存后不自动发布/生效，已发布内容冻结，未保存修改关闭前确认。新增「从技能仓库导入」弹窗：远程列表搜索（本地过滤）、详情只读预览、已导入标记、本地版本号（默认建议下一个版本）、导入后自动打开草稿编辑器；未配置时给出 `biz.skillRepository.baseUrl` 提示。列表新增「来源」列。
- **测试/验证**：新增 `tests/skill-repository.test.ts`（列表/详情、未配置、非法名称/超长内容、非 2xx/非法 JSON/结构、超时）与 `tests/skill-editor-model.test.ts`（frontmatter 最小改写/块状标量、章节拆合与围栏代码块、版本建议、默认文档、前端预检）；`tests/config.test.ts` 增 `skillRepository` 归一化/校验/schema 默认一致；`tests/biz-admin-api.test.ts` 增远程列表/详情/导入（沿用 user_template、不自动发布、来源字段、source_modified、重复/非法内容/远程 500、未配置）；`tests/context-migration.test.ts` / `tests/biz-migration.test.ts` 适配 v10（fixture 删除 v10 来源列）。`npm run build`、`npm test` 结果见交付说明。
- **边界**：运行时仍只读 bridge 本地 SQLite，不实时访问 SkillRepository；本轮未做远程历史版本、归档下载、自动同步/定时拉取、SSRF 白名单和远程鉴权配置（SkillRepository 对外当前无鉴权）；`dist/` 便携包与 POC 测试环境在本次构建后另行刷新。

## 0.2.2-dev.20261228b（未发布开发版本）

**提示词模板按通用 Skill 协议重构（2026-12-28，仅 dev；不保留向前兼容）**

- **数据模型**：提示词模板版本由「自定义六字段」改为「通用 `SKILL.md`（YAML frontmatter 至少 `name` / `description`，后接 Markdown 正文）+ bridge 私有 `user_template`（运行期 `{{var}}` 模板）」。`biz_prompt` 新增 `skill_md` 列（schema v8 → v9，沿用迁移前备份）；旧 `system_policy` / `description` / `when_to_use` / `examples` / `output_contract` 列停用、不再读/写（旧行 `skill_md` 为空，不再可用；按约定不考虑向前兼容）。
- **运行时语义**：系统指令取 `SKILL.md` frontmatter 之后的正文、trim 后原样使用；正文里的 `{{...}}` 保持字面量、不参与变量渲染（`form-mate` 示例输入里的占位符不会被替换）。`user_template` 继续由既有渲染器单次替换 `{{name}}` / `{{a.b}}`；`composeCapabilityPrompt` 顺序（系统指令 → 渲染后的 user_template → 上下文注入 → 用户输入）不变，上下文注入 v0.3 未改。
- **校验**：新增 `src/shared/skill-doc.ts`，对齐 SkillRepository 的 `parseSkillMd` 约束（frontmatter 必填 `name` / `description`、name 正则与 64 字符上限、description 1024 码点、`SKILL.md` ≤ 512 KiB、可选字段类型等）；不合法返回 `InvalidRequestError`，不截断、不丢内容。
- **管理面**：`POST /bizbridge/api/v1/admin/capabilities/prompt` 的 `save` / `update` 入参改为 `skillMd`、`userTemplate`；返回行包含 `skill_md`、`skill_name`、`skill_description`、`user_template`。管理台提示词弹窗改为「SKILL.md 编辑器 + 用户模板」；新建能力时自动生成的默认草稿是最小可解析 `SKILL.md`。
- **能力包与发布脚本**：`capabilities/form-mate` 提示词迁为 `SKILL.md`（采用 SkillRepository 的 form-mate v2 内容）+ `prompt/user.md`（`user_template`）；`capability.json` 的 `prompt` 改为 `{ "skill": "SKILL.md", "user": "prompt/user.md" }`；`publish-capability.mjs` 按新字段上传 `skillMd` / `userTemplate`；版本标记 capability 2.19.0 / artifact 2.18.1 / prompt 2.8.0（尚未实际发布到桥）。
- **测试与构建**：`npm run build` 成功（含管理台 Vite 构建）；`npm test` **535 / 535 pass**（新增 `skill-doc` 7 项、`biz-admin-api` 提示词 API 1 项；迁移/路由/上下文测试夹具同步改为 SKILL.md），0 fail。

## 0.2.2-dev.20261228（未发布开发版本）

**适配 DSH 0.4.0-rc.1 尖端（2026-12-28，仅 dev，未合并 main、未打 tag、未发布）**

- **上游基线**：`deepseek-harness` `dsh-v0.3.0-rc.5`（`42235f1263`，2026-12-23）→ `upstream/master` `a27af8b272`（`0.4.0-rc.1`，2026-12-26 发布），共 1125 个提交。`apps/cli` 与各 `@deepseek-ai/dsh-*` 包版本均为 `0.4.0-rc.1`；Node 引擎仍为 `^24.22.3 || >=26.13.1`。
- **破坏性变化与修复**：0.4.0 的 workspace 存储域升到 v3，`Workspace.path` 与 `Workspace.status()` 被移除，工作区主目录改由默认环境给出（`ctx.workspaceRegistry.environments.mainDirectory(workspace.defaultEnvironmentId)`）。据此改造 `src/panel/workspaces.ts`：
  - `PanelWorkspaceLike` 去掉 `path`、增加 `defaultEnvironmentId`；`PanelWorkspaceRegistryLike` 增加 `environments.mainDirectory()`；新增 `workspacePath()` 统一解析默认环境主目录。
  - 面板「会话工作区」只读视图与会话同步（按主目录匹配已存在项目）均改用该主目录；`BridgeWorkspaceView.workspaces[].path` 输出字段保持不变。
  - 修复现象：宿主存在任一工作区（例如登录后自动创建的「默认工作区」）时，`GET /bizbridge/panel/workspaces` 曾因 `workspace.path === undefined` 返回 500（`The "paths[0]" argument must be of type string. Received undefined`）；修复后返回 200 并正确过滤非桥接根下的工作区。
  - `tests/panel-workspaces.test.ts` 按 0.4.0 形态重构 mock（`defaultEnvironmentId` + `environments.mainDirectory`）并覆盖只读、同步、归档逻辑。
- **兼容性核对（0.4.0 升级指南逐条）**：`ctx.agents.create/resume/get`（`agent-loop-create` 已是新式用法）、`sessionPersistence.stat/list`、`sessionQuery.readSession`、`ctx.attachments.saveImage/saveFile`、`ctx.llm.resolveCallConfig`、`ctx.webServer.register/getOrigin`、`systemPrompt.section/getSectionOrder`、`tools.restrict`、`sandbox/mode` 事件、`agent/assistant-stream`/`session/event`/`agent/inbox/claimed`/`agent/error` 监听均保留。客户端 `slots`/`locale`/`configForms` 与 `plugins.bundle.config`/`plugins.detail.section`/`settings.section`/`sidebar.panellist` 槽位仍有效，`@deepseek-ai/dsh-client-ui-primitives` 仍在。未受影响项：`agentCarrier`/`parentAgentOptionsForDelegation`（未引用）、`cordis` 事件第三参对象与 `remote.* → remote:*` 关联服务键（桥接只用两参 `ctx.on`，客户端无 remote 注入）、`JobRegistry`、`newFilePreview`、PTC、`sessionSearch`（桥接用 `sessionQuery` 读取会话消息，未用搜索工具/端点）、`auxiliary-model`/`timeline`、`client-commands`、`input-trigger`、`team-menu`、`transcript-width`、`subagent-fork-step`、`workspace-session-stop-session-ids`、`llm` 类型映射声明、`std:timer`（桥接不注入 timer）。pi-ai 1.11.0 模型目录变更属于宿主数据：桥接的模型同步/列示直接读取宿主模型目录，自动继承；此前保存的 `modelOverrides` 若引用已移除模型 ID，仍需按宿主提示处理（插件运行时不缓存模型目录）。
- **版本闸门**：`version` 保持未发布的 `0.2.2`；`engines.dsh` → `^0.4.0-rc.1`；7 个 `@deepseek-ai/dsh-*` peer（agent/session/llm/session-persistence/host-webserver/attachment/app-boot）→ `^0.4.0-rc.1`；`@deepseek-ai/cordis` `^4.1.0` → `^4.3.0`、`@deepseek-ai/schemastery` `^3.19.0` → `^3.21.0`（与 0.4.0-rc.1 宿主对齐）；`engines.node` 保持 `^24.22.3 || >=26.13.1`。
- **依赖锁**：`pnpm install --prefer-offline`（pnpm `12.30.1`）重解析：7 个直接 `dsh-*` 全为 `0.4.0-rc.1`，`@deepseek-ai/cordis` 实装 `4.3.0`、`@deepseek-ai/schemastery` 实装 `3.21.0`；`pnpm-lock.yaml` 无 `0.3.0-rc.5` 残留；`pnpm peers check` 输出 `No peer dependency issues found`；本次安装未触发 `minimumReleaseAge` 拦截，`pnpm-workspace.yaml` 未改（保留历史排除项）。
- **兼容性卡与文档**：`client.js` 中英文两处 `compatDshValue` → `^0.4.0-rc.1`；`tests/client-compat.test.ts` 注释同步 0.4.0-rc.1（断言仍与 `package.json#engines` 对齐）；`README.md` 准备条件改为 DSH `0.4.0-rc.1` 的引擎要求。
- **便携包配置**：`tools/bundle/bundle.config.json` 的 `dshVersion` → `0.4.0-rc.1`；`tools/bundle/templates/cordis.patch.yml` 仅同步版本注释。核对 0.4.0-rc.1 官方 `dsh-sdk-app` 的 `cordis.patch.yml`：Office 插件行仍为 `office-kit` / `tool-document` / `workspace-dependencies` / `skill-office`，与模板一致，行未改动。本轮未重建 win-x64 便携包。
- **自动化回归**：`npm run build` 成功（`lib/index.mjs` 1.20 MB、`lib/panel.mjs` 67.45 kB、共享 runtime chunk 47.41 kB）；`npm test` **527 / 527 pass、0 fail、0 skipped**（含 `panel-workspaces` 6 / 6）；`node scripts/release.mjs 0.2.2` 覆盖重建 `release/dsh-biz-bridge-0.2.2.tgz`（857,401 B，SHA-256 `f5bab6a35391879c108052823940bf7f83587c7fd1c1a4e622bbb295fd653a4b`，37 个 tar 条目 / 27 个包内文件）；包内 `engines.dsh=^0.4.0-rc.1`、7 个 `dsh-*` peer 为 `^0.4.0-rc.1`、`client.js` 两处 `^0.4.0-rc.1`，`lib/index.mjs`、`lib/panel.mjs` SHA-256 与源码构建产物一致。
- **0.4.0-rc.1 实机验证**（隔离 npm 宿主 `@deepseek-ai/dsh@0.4.0-rc.1`，Node `v24.23.0`，独立 `DSH_HOME=.tmp-test/bizbridge-040rc1/verify/home`，双 profile：panel `b040bridge` 端口 57660、runtime `b040bridge-runtime` 端口 42771）：
  - runtime 启动激活成功（`[dsh-biz-bridge] activated`，面板报告宿主 `dshVersion=0.4.0-rc.1` 来自 app-boot）；HTTP runtime 13/13、panel 8/8、shutdown 3/3 全部通过（RSA 签名、未知 client、错误签名、过期时间戳、nonce 防重放、缺 esign/错 esign 拒绝、异源 Origin 403、同源 200、shutdown 后进程退出并记录 stopped 等）。
  - Web GUI（Edge headless + CDP，中文界面）：21/21 通过（登录、0.4.0 插件管理器新界面、业务桥接服务条目、统一详情页「设置/概述」标签、兼容性卡 `^0.4.0-rc.1`、`plugins.bundle.config` / `plugins.detail.section` 槽位渲染、侧边栏面板、无 console 异常/错误）。
  - 工作区：宿主 `storages/workspace.json` 为 v3（含默认工作区）；`GET /bizbridge/panel/workspaces` 与 `POST /bizbridge/panel/workspaces/sync` 均 200（同步返回 `sessions:0, created:[], attached:0, failed:[]`），验证新环境主目录 API 生效。
  - 边界：未调用真实模型或外部 ACP，runtime 启动后模型目录 0 个模型；未实机跑面板「启动/停止服务」「归档未归组会话」等带副作用路径；未复测归档；未验证旧版 DSH 回退（workspace v3 不支持回退到 0.3.x 读取）；未重建 win-x64 便携包。

## 0.2.2-dev.20261225（未发布开发版本）

**适配 DSH 0.3.0-rc.5 尖端（2026-12-25，仅 dev，未合并 main、未打 tag、未发布）**

- **上游基线**：`deepseek-harness` `dsh-v0.3.0-rc.4` → `dsh-v0.3.0-rc.5`（2026-12-23 发布，7 个提交）。rc.5 代码改动仅两处：`tool-pwsh` 执行/回放时接受省略的 `description`（模型 schema 仍要求，传入时必须非空）；`ui-tool` 终端卡片改为 `isStatuslessShellCall`，并识别前台命令超时后转后台任务的结果标记，`pwsh` 与 `bash` 使用同一套判定。桥接未引用上述内部符号（`src/**` 零改动），所依赖的 7 个 `dsh-*` 包与 `ctx` 接口均无破坏性变化；除版本号外，上游 `package.json` 元数据无变化。
- **版本闸门**：`version` 保持未发布的 `0.2.2`；`engines.dsh` → `^0.3.0-rc.5`；7 个 `@deepseek-ai/dsh-*` peer（agent/session/llm/session-persistence/host-webserver/attachment/app-boot）→ `^0.3.0-rc.5`；`engines.node` 保持 `^24.22.3 || >=26.13.1`，`@deepseek-ai/cordis ^4.1.0`、`@deepseek-ai/schemastery ^3.19.0` 区间保持。
- **依赖锁**：`pnpm install` 重解析，7 个直接 `dsh-*` 实装均为 `0.3.0-rc.5`；`@deepseek-ai/cordis` 实装升到 `4.2.1`（rc.5 的 `dsh-*` 声明 peer `~4.2.1` 所需，`cordis-plugin-group/loader/include` 随之到 `1.2.1`）；`pnpm-workspace.yaml` 追加 23 条 rc.5 `minimumReleaseAgeExclude`（保留历史条目）。
- **兼容性卡**：`client.js` 中英文两处 `compatDshValue` → `^0.3.0-rc.5`；`tests/client-compat.test.ts` 注释同步 rc.5（断言仍对齐 `package.json`）；`README.md` 准备条件改为 DSH `0.3.0-rc.5` 的引擎要求。
- **便携包配置**：`tools/bundle/bundle.config.json` 的 `dshVersion` → `0.3.0-rc.5`；`tools/bundle/templates/cordis.patch.yml` 仅同步版本注释（Office 插件行未变）。本轮未实际重建 win-x64 便携包。
- **自动化回归**：`npm run build` 成功（`lib/index.mjs` 1.20 MB、`lib/panel.mjs` 67.13 kB、共享 runtime chunk）；`npm test` **527 / 527 pass、0 fail、0 skipped**；`node scripts/release.mjs 0.2.2` 覆盖重建 `release/dsh-biz-bridge-0.2.2.tgz`（857,298 B，SHA-256 `b9fbc831dfef32a633fda105183fdaf6d2e6351c1601bfee3dcb7dd4cc71d2a9`，37 个条目），包内 `engines.dsh=^0.3.0-rc.5`、7 个 peer 为 rc.5、`client.js` 两处 `^0.3.0-rc.5`，`lib/index.mjs`、`lib/panel.mjs` 与 `README.md` 哈希与源码一致。
- **rc.5 实机验证（本机已安装 DSH 0.3.0-rc.5 Desktop CLI，隔离 `DSH_HOME=.tmp-test/rc5-verify/home`，不触碰既有 profile）**：`rc5bridge`（web/panel）与 `rc5bridge-runtime`（headless）两个专用 profile 的 `--dump-config` 均 exit 0、stderr 为空，含 `dsh-biz-bridge/runtime` 与 `bizbridge-panel`。panel `/bizbridge/panel/host` 返回 `dshVersion:"0.3.0-rc.5"`、`nodeVersion:"v24.22.3"`、`platform:"win32"`，`verify-http.mjs panel` **8 / 8 ALL PASS**；runtime `GET /bizbridge/health` → 200 `version 0.2.2`，RSA 签名、nonce 防重放、错误签名/过期拒绝均通过，`verify-http.mjs runtime` **13 / 13 ALL PASS**，`shutdown` **3 / 3 ALL PASS**（进程退出、DB 追加 stopped、started 未增）。Headless Edge + CDP 真实 rc.5 Web GUI **21 / 21 PASS**：侧边栏行、已安装插件卡片（`data-plugin-package=dsh-biz-bridge`、运行中）、详情兼容性卡 `^0.3.0-rc.5`、`plugins.bundle.config` / `plugins.detail.section` / `actions` / `badge` 槽位、内嵌主面板与控制台/DOM 卫生均通过。
- **范围**：仅 `dsh-biz-bridge` dev 迭代（未合并 main、未打 tag、未发布）；便携包、既有部署环境与 acp-ui 不在本轮改动范围。

## 0.2.2-dev.20261218（未发布开发版本）

**适配 DSH 0.3.0-rc.4 尖端（2026-12-18，仅 dev，未合并 main、未打 tag、未发布）**

- **上游基线**：`deepseek-harness` `d87fa15ef2`（rc.3 同步点）→ `9e7a095561`（`upstream/master` 尖端，`0.3.0-rc.4`，73 个提交）。rc.4 主要变化包括插件管理已安装工作区/详情页重做（统一设置/概述页签、新增 `pluginSections`/`plugins.detail.shell`）、执行主机策略与 allowed-hosts 调整（`tool-exec-host` 改名 `exec-host-policy`，移除 `allowHostSwitch`）、移除 workflow/Ralph、`session/events` 取代 `session/page` 等。桥接依赖的 7 个 `dsh-*` 包及所用 `ctx` 接口未被破坏：`dsh-agent` 仅注释，`dsh-app-boot` 内部模板/键判断调整，`dsh-host-webserver` 仅将类型拆到 `types.ts`，`dsh-attachment`、`dsh-llm`、`dsh-session`、`dsh-session-persistence` 无涉及桥接所用接口的变更；桥接 `src/**` 业务源码零改动。
- **版本闸门**：`version` 保持未发布的 `0.2.2`；`engines.dsh` → `^0.3.0-rc.4`；7 个 `@deepseek-ai/dsh-*` peer（agent/session/llm/session-persistence/host-webserver/attachment/app-boot）→ `^0.3.0-rc.4`；`engines.node` 保持 `^24.22.3 || >=26.13.1`，`@deepseek-ai/cordis ^4.1.0`、`@deepseek-ai/schemastery ^3.19.0` 区间保持。
- **依赖锁**：`pnpm install` 重解析，7 个直接 `dsh-*` 依赖实装均为 `0.3.0-rc.4`；`pnpm-workspace.yaml` 追加 23 条 rc.4 `minimumReleaseAgeExclude`（保留历史条目）。
- **兼容性卡**：`client.js` 中英文两处 `compatDshValue` → `^0.3.0-rc.4`；`tests/client-compat.test.ts` 注释同步 rc.4（断言仍对齐 `package.json`）；`README.md` 准备条件改为 DSH `0.3.0-rc.4` 的引擎要求。
- **便携包配置**：`tools/bundle/bundle.config.json` 的 `dshVersion` → `0.3.0-rc.4`；`tools/bundle/templates/cordis.patch.yml` 仅同步版本注释，Office 插件行与 rc.4 官方 `dsh-sdk-app` 一致（该文件相对 rc.3 无改动）。本轮未实际重建 win-x64 便携包。
- **自动化回归**：`npm run build` 成功（`lib/index.mjs` 1.20 MB、`lib/panel.mjs`、共享 runtime chunk）；`npm test` **527 / 527 pass、0 fail、0 skipped**；`node scripts/release.mjs 0.2.2` 覆盖重建 `release/dsh-biz-bridge-0.2.2.tgz`（857,303 B，SHA-256 `37127bf8ebeb4b243cc2536ba710f4f3e01b1eeb1775e9c5794e68c8dd183da3`，37 个条目），包内 `engines.dsh=^0.3.0-rc.4`、7 个 peer 为 rc.4、`client.js` 两处 `^0.3.0-rc.4`，`lib/index.mjs` 与 `README.md` 哈希与源码一致。
- **rc.4 实机验证（上游 checkout 本地构建 CLI `0.3.0-rc.4`，隔离 `DSH_HOME=.tmp-test/rc4-verify/home`，不触碰既有 profile）**：`rc4bridge`（web/panel）与 `rc4bridge-runtime`（headless）两个专用 profile 的 `--dump-config` 均 exit 0、stderr 为空，含 `dsh-biz-bridge/runtime` 与 `bizbridge-panel`。panel `/bizbridge/panel/host` 返回 `dshVersion:"0.3.0-rc.4"`、`nodeVersion:"v24.23.0"`，`verify-http.mjs panel` **8 / 8 ALL PASS**；runtime `GET /bizbridge/health` → 200 `version 0.2.2`，RSA 签名、nonce 防重放、错误签名/过期拒绝均通过，`verify-http.mjs runtime` **13 / 13 ALL PASS**，`shutdown` **3 / 3 ALL PASS**（进程退出、DB 追加 stopped、started 未增）。Headless Edge + CDP 真实 rc.4 Web GUI **20 / 20 PASS**：插件侧栏行、新版已安装工作区条目、统一设置/概述页签与详情配置块、兼容性卡 `^0.3.0-rc.4`、`plugins.bundle.config`/`plugins.detail.section` 槽位、内嵌主面板与控制台/DOM 卫生均通过。
- **范围**：仅 `dsh-biz-bridge` dev 迭代（未合并 main、未打 tag、未发布）；便携包、183 部署环境与 acp-ui 不在本轮改动范围。`deepseek-harness` 本地 `master` 已快进至 `9e7a095561`，本轮未推送 fork 的 `origin/master`。

## 0.2.2-dev.20261217（未发布开发版本）

**适配 DSH 0.3.0-rc.3 尖端（2026-12-17，仅 dev，未合并 main、未打 tag、未发布）**

- **上游基线**：`deepseek-harness` `5cbf6b8d61`（rc.2 同步点）→ `d87fa15ef2`（`upstream/master` 尖端，`0.3.0-rc.3`，247 个提交）。官方 rc.3 发布说明为 CUA 默认启用、CUA 投屏虚拟指针与 Windows 按键/鼠标释放修复、Chat 模式工具收敛、user-questions 截止期重构、session fork/持久化调整、vendor 升级（`cordis 4.2.1`、`schemastery 3.20.1` 等）。桥接依赖的 7 个 `dsh-*` 包中，agent 仅注释/字段说明变化，host-webserver、attachment 等无涉及桥接所用接口的破坏性变更；桥接 `src/**` 业务源码零改动。
- **版本闸门**：`version` 保持未发布的 `0.2.2`；`engines.dsh` → `^0.3.0-rc.3`；7 个 `@deepseek-ai/dsh-*` peer（agent/session/llm/session-persistence/host-webserver/attachment/app-boot）→ `^0.3.0-rc.3`；`engines.node` 保持 `^24.22.3 || >=26.13.1`；`@deepseek-ai/cordis ^4.1.0`、`@deepseek-ai/schemastery ^3.19.0` 区间保持（宿主 rc.3 提供 4.2.1 / 3.20.1，均在区间内）。
- **依赖锁**：`pnpm install` 重解析，实装 7 个 `dsh-*` 均为 `0.3.0-rc.3`，锁文件不再含 `0.3.0-rc.2`；pnpm 11 自动在 `pnpm-workspace.yaml` 追加 23 条 rc.3 `minimumReleaseAgeExclude`（保留历史 rc.1/rc.2 条目）。
- **兼容性卡**：`client.js` 中英文两处 `compatDshValue` `^0.3.0-rc.2` → `^0.3.0-rc.3`；`tests/client-compat.test.ts` 的适配注释同步 rc.3（断言仍对齐 `package.json`）。`README.md` 准备条件改为 DSH `0.3.0-rc.3` 的引擎要求。
- **便携包配置**：`tools/bundle/bundle.config.json` 的 `dshVersion` → `0.3.0-rc.3`；`tools/bundle/templates/cordis.patch.yml` 仅同步版本注释，Office 插件行继续对齐 rc.3 官方 `dsh-sdk-app` 的 `cordis.patch.yml`（rc.3 发布 tag 该文件与 rc.2 相同；上游 master 在 rc.3 发布后新增的 `progress-updates` 行不在 rc.3 发布包内，未引入）。本轮未重建 win-x64 便携包。
- **自动化回归**：`npm run build` 成功（`lib/index.mjs`、`lib/panel.mjs`、`lib/runtime-endpoint-HeLgOns2.mjs`）；`npm test` **527 / 527 pass、0 fail、0 skipped**；`node scripts/release.mjs 0.2.2` 覆盖重建 `release/dsh-biz-bridge-0.2.2.tgz`（857,301 B，SHA-256 `07e0448d8a84d3418a7bdb57a63c7b7bf192eb21000d1b176c13e829770328e0`），解包核对 `package.json` `engines.dsh=^0.3.0-rc.3`、7 个 `dsh-*` peer 为 rc.3、`client.js` 两处 `^0.3.0-rc.3` 且无旧 rc.2 文案。
- **rc.3 实机验证（安装版 CLI `dsh --version = 0.3.0-rc.3`，隔离 `DSH_HOME=.tmp-test/rc3-verify/home`，不触碰既有 profile）**：`rc3bridge`（web/panel）与 `rc3bridge-runtime`（headless）两个专用 profile 的 `--dump-config` 均 exit 0、stderr 为空，含 `dsh-biz-bridge/runtime` 与 `bizbridge-panel` 且无禁用；panel `/bizbridge/panel/host` 返回 `dshVersion:"0.3.0-rc.3"`、`nodeVersion:"v24.22.3"`，`verify-http.mjs panel` **8 / 8 ALL PASS**；runtime 启动日志含 `biz 平台就绪`、`上下文拓展接口就绪`、`activated`，`GET /bizbridge/health` → 200 `{"ok":true,"schema":1,"version":"0.2.2"}`，`verify-http.mjs runtime` **13 / 13 ALL PASS**，`verify-http.mjs shutdown` **3 / 3 ALL PASS**（进程退出、DB 追加 stopped、started 未增）。
- **范围**：仅 `dsh-biz-bridge` dev 迭代（未合并 main、未打 tag、未发布 npm/GitHub Release）；便携包、183 部署环境与 acp-ui 不在本轮改动范围。上游 `deepseek-harness` 本地 `master` 已更新至 `d87fa15ef2`，其 fork `origin/master` 已同步至同一提交。

## 0.2.2-20261215（未发布开发版本）

**上下文拓展接口（MCP 上下文注入，2026-12-16，dev 未发布）**

- **能力链路新增「上下文拓展接口」**：能力对话在 `authorize` 放行且提示词模板渲染完成后，桥接按（能力 × client）开放关系上管理员配置的上下文来源，以 MCP（Streamable HTTP，官方 `@modelcontextprotocol/sdk` 1.32.2 客户端，每次新建、不缓存、不重试、不跟随重定向）调用业务系统后端的 MCP Server 工具（默认 `get_context`）。工具入参与 authorize 同构五字段：`clientId`、`capability{slug,name}`、`sessionId`（业务原始值）、`bizId`、`credentials`（透传凭证，剥离 `bizbridge_admin` 管理台 Cookie 与内部头）；不转发 payload/text/attachments 全量。未声明或未启用时零请求、零记录、提示词与旧行为逐字符一致。
- **注入与护栏**：工具返回文本（仅 text 块按序拼接）原文注入到渲染后的模板之后、`## 用户输入` 之前，不参与模板渲染、不进 system 指令位；固定标题/泛化说明 + 每次 128-bit 随机 nonce 边界包裹，原文逐字节保真；默认 32 KiB、硬上限 64 KiB，超限判 `too_large` 不截断；空内容/纯空白判 `empty` 不注入并继续。
- **失败语义与错误码**：`onFailure=block`（默认）拦截整次调用——抛 `ContextUnavailableError`（新增 `E_CONTEXT_UNAVAILABLE`，超时 504、其余 502，对外固定文案，不暴露上游状态/错误类型/原文），不进入模型、不写 `capability.chat`；`onFailure=skip` 降级为不注入并继续，写 `context.degraded` 审计。错误类型：`timeout`/`network_error`/`redirect`/`protocol_error`/`invalid_response`/`tool_error`/`tool_not_found`/`discovery_failed`/`too_large`/`canceled`。
- **出站安全**：`server_url` 仅 http(s)、≤2048 字符、origin 与 `client.authorize_url` 同源或命中 `biz.context.trustedOrigins`；默认拒绝私网/回环/链路本地解析结果（`biz.context.allowPrivateAddresses=false`），逐请求 DNS 解析固定并校对全部地址，直连不走环境代理，禁重定向，`Accept-Encoding: identity` 不自动解压。
- **记录与清理**：新增 `biz_capability_context_source`（每能力×client 唯一来源声明，`enabled` 默认关闭）与 `biz_context_snapshot`（每次供给一条，仅 `ok` 存一份原文，其余 NULL）；运行日志模块 `context` 只记元数据；审计新增 `context.source.saved`/`context.source.cleared`/`context.blocked`/`context.degraded`；快照按天/行数/容量在启动与每日清理。
- **数据库升级 v7→v8**：已有文件库迁移前自动 `VACUUM INTO` 备份到 `data/backups/pre-v8-from-v7-<时间戳>.db`，校验完整性/版本并写 `.meta.json`（bytes/sha256）；备份或迁移失败拒绝启动（`E_SCHEMA_MIGRATION`）；回滚需恢复备份并用旧版打开（旧版不能直接打开 v8）。
- **管理面**：新增管理 API `/admin/capabilities/context-source`（`get`/`set`/`clear`/只读 `snapshots` 摘要，不返回原文），管理台能力详情「上下文来源」弹窗（读取/保存/清除、校验与已撤销只读）；`docs/api.md`、`docs/config.md`、`docs/security.md`、`docs/README.md`、`README.md` 同步更新。
- **配置**（`biz.context`，全部有缺省）：`timeoutMs` 3000（100–30000）、`maxBytes` 32768（≤65536）、`trustedOrigins` []、`allowPrivateAddresses` false、`snapshotRetentionDays` 30、`snapshotMaxRows` 50000、`snapshotMaxBytes` 200 MiB。
- **测试服务与测试**：新增 `tools/context-test-server/`（test-only MCP Server：normal/empty/tool_error/slow/large/inject/echo 场景与 `/redirect` `/http500` `/close` 异常端点，含 README）；`tests/` 新增上下文相关 10 个测试文件（契约/注入/Provider/Store/配置/迁移/真实 SDK 客户端/路由/管理 API/E2E/测试服务），`npm test` 共 60 个文件；`package.json` devDependencies 新增 `@modelcontextprotocol/sdk@1.32.2`（tsdown 打入 `lib/`，不新增运行时 npm 依赖）。
- **范围**：仅 `dsh-biz-bridge` dev 迭代（未合 main、未打 tag、未发布 tgz/便携包）；知识库检索/RAG/citation、模型工具化、多来源并发、SDK 改动均不包含。

> 版本号说明：`0.2.1` 已发布（main `a221d26`、tag `v0.2.1`）；`0.2.2` 仍在 dev，尚未合并 main、未打 tag、未发布，因此本轮 DSH 0.3.0-rc.2 尖端适配并入同一个未发布的 `0.2.2`，不另起新版本号（本轮适配曾在 dev 中间提交中误递增版本并生成中间 tgz，经用户指正已撤销递增并删除中间 tgz）。最终交付态以本段 rc.2 适配为准；下方「rc.1 中间态」仅保留开发过程记录，已被 rc.2 最终态取代。

**最终态：适配 DSH 0.3.0-rc.2 尖端（2026-12-15）**

- **版本闸门**：`version` 定为未发布的 `0.2.2`；`engines.dsh` → `^0.3.0-rc.2`；7 个 `@deepseek-ai/dsh-*` peer → `^0.3.0-rc.2`；`engines.node` 保持 `^24.22.3 || >=26.13.1`；`@deepseek-ai/cordis` `^4.1.0`、`@deepseek-ai/schemastery` `^3.19.0` 保持（宿主 rc.2 提供 4.2.0 / 3.20.0，均在区间内且源码零改动）。`pnpm-lock.yaml` 重解析（实装 7 个 dsh-* 均为 `0.3.0-rc.2`），pnpm 11 自动在 `pnpm-workspace.yaml` 追加 23 条 rc.2 `minimumReleaseAgeExclude`。构建产物（`lib/*.mjs`、`client.js`、管理台 bundle）未内联插件版本号；版本修正后重新 `npm run build`（exit 0）输出哈希与修正前一致。
- **依赖面核对（rc.1 → HEAD，108 个提交）**：无 breaking，`src/**` 功能源码零改动。webserver / attachment / session-persistence / ui-primitives 源码零改动；`core/agent` 仅删除未用的 `AgentRegistry.register(agent)`，bridge 只用 `agents.create/resume/get` 与 `installModelSelection`；ui-plugin-manager 仅新增 `plugins.item.control` 槽位与 `openItem`，插件用的 `plugins.bundle.config` / `plugins.detail.section` 仍在；`settings.section` / `sidebar.panellist` / `main` 仍在；app-boot 仅新增 `@deepseek-ai/dsh-cua-bundle` 迁移。
- **修复（rc.1 遗漏）**：插件详情页「兼容性」卡字面量未随 rc.1 更新——`client.js` 中英文两处 `compatDshValue` `^0.2.2-rc.5` → `^0.3.0-rc.2`，`compatNodeValue` `≥ 22` → `^24.22.3 || >=26.13.1`。新增 `tests/client-compat.test.ts`（3 条：两处文案与 `package.json` engines 一致、不再注册 `settings.plugins.tab`/`showPluginsTab`）；`npm test` 脚本纳入既有的 `tests/web-routes-auth.test.ts` 与新的 `tests/client-compat.test.ts`。
- **构建/回归**：`npm run build` → `lib/index.mjs` 474.56 kB、`lib/panel.mjs` 67.13 kB、`lib/runtime-endpoint-BFmKHBD5.mjs` 39.70 kB，管理台 `public/static/admin/assets/index-DRjpb5pp.js` 1268.35 kB；版本修正后全量复跑 `npm test` **419 tests / 419 pass / 0 fail / 0 cancelled / 0 skipped**（408 基线 + 8 路由鉴权 + 3 兼容性；rc.1 的 1 skipped 是符号链接权限条件用例，本轮环境可建链接故通过；测试中无硬编码插件版本号）。注：`pnpm build` 在 pnpm 11 `verify-deps-before-run` 下会因 `minimumReleaseAge` 报 `ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION`，改用 `npm run build`（脚本一致）。
- **发布包**：`node scripts/release.mjs 0.2.2` 覆盖重建 `release/dsh-biz-bridge-0.2.2.tgz`（exit 0，**678,742 B**，SHA-256 `2f822e84951b00bd755a5d733bd05cd9bf32462b5bf231824960dee1d60372b6`；同名替换 rc.1 时期的旧包，旧包 1,087,359 B；中间态 tgz 已删除；README 最终修订后再次覆盖重建并重新校验）。`tar -tzf` 37 个条目；解包到临时目录核对：包内 `package.json` `version=0.2.2`、`engines.dsh=^0.3.0-rc.2`、7 个 dsh-* peer `^0.3.0-rc.2`，无旧版本字符串；包内 `README.md`（12,113 B，含「未发布开发版本」与最终 0.2.2 安装示例）、`lib/index.mjs`（474,557 B）、`lib/panel.mjs`（67,130 B）、`lib/runtime-endpoint-BFmKHBD5.mjs`（39,702 B）、`client.js`（65,534 B）、`public/static/admin/index.html`（355 B）、`public/static/admin/assets/index-DRjpb5pp.js`（1,268,353 B）与代码目录对应文件 SHA-256 逐一一致；包内 `client.js` 含 `^0.3.0-rc.2`、不含旧 `^0.2.2-rc.5`。`pnpm-workspace.yaml` 的 23 条 rc.2 `minimumReleaseAgeExclude` 为 pnpm 11 自动生成，经 lead 同意随本次提交；`pnpm install --frozen-lockfile --config.minimum-release-age=0` 校验 136 entries 通过。
- **rc.2 实机验证（版本修正后关键项已复验，全部通过）**：详见 `docs/dsh-adaptation/dsh-0.3.0-rc2-tip-verification.md`。A1：CLI `--version` = `0.3.0-rc.2`；`rc2bridge` / `rc2bridge-runtime` 两个独立干净 profile `--dump-config` exit 0、含 `bizbridge-panel` / `dsh-biz-bridge/runtime` 且无 `disabled`，启动 stderr 无 `disabling profile plugin`。A2a（v0.2.2 复跑）：runtime `verify-http.mjs runtime` 13/13（health 200 `version 0.2.2`；无签名/错签/未知 client/过期时间戳/nonce 重放 401 插件 JSON；RSA 签名 `stats`、`tasks/list` 200；shutdown 无/错 esign 403）、`shutdown` 正确 esign 200 后进程退出且 DB `started 2→2 / stopped 1→2`（不新增 started，追加 stopped）；panel 8/8（`status`/`host`/`instances`/`workspaces` 200，`host.dshVersion=0.3.0-rc.2`；`/bizbridge/panel` 与 web profile 的 `/bizbridge/health` 404；同源 Origin 200，异源 Origin 被宿主 webserver 先行拒绝 403 `forbidden`，插件自身 loopback/同源/403 三规则由单测覆盖）。浏览器：headless Edge 159 + CDP 复验 20/20，Plugins 页「已安装插件」卡片、详情页（`业务桥接服务 v0.2.2`、`当前版本 0.2.2`、来源 `link:…/code`、兼容性卡显示 `^0.3.0-rc.2` / `^24.22.3 || >=26.13.1`、内嵌面板「宿主机 DSH 版本 0.3.0-rc.2」）、侧边栏「业务桥接服务」主页面均渲染；`[role=tab]` 为 0、DOM 无旧 `settings.plugins.tab`/`showPluginsTab` 残留，无未捕获异常、无 React 19/未知槽位错误（最终复跑仅宿主 `deepseek-account` 3 条账号读取 `console.error`，登录前首页即出现，与 bridge 无关）。

**rc.1 中间态（2026-12-14，已被上方 rc.2 最终态取代）**

适配 DSH 0.3.0-rc.1（当时 `engines.dsh` / 7 个 peer 为 `^0.3.0-rc.1`、插件版本号仍是未发布的 0.2.2；最终值以本条目上方 rc.2 最终态为准）：
- **版本闸门**：`engines.dsh` 升 `^0.3.0-rc.1`，`engines.node` 升 `^24.22.3 || >=26.13.1`；7 个 `@deepseek-ai/dsh-*` peer 升 `^0.3.0-rc.1`（`@deepseek-ai/cordis` `^4.1.0`、`@deepseek-ai/schemastery` `^3.19.0` 保持）；`pnpm-lock.yaml` 同步。
- **HTTP 鉴权**：宿主 0.3.0 起 `WebRoute.auth` 默认 `required`，预检会在插件自身验签之前拒绝未携带宿主凭据的请求。13 条路由（runtime 3 条：`/bizbridge` 前缀、`/bizbridge/health`、`/bizbridge/shutdown`；panel 7 条；workspaces 3 条）显式声明 `auth:'anonymous'`，改由插件自身校验：runtime 保留 RSA-SHA256 验签 + nonce 防重放 + 关机 esign；panel/workspaces 增加 loopback 或同源 Origin 校验（否则 403 `PANEL_ORIGIN_FORBIDDEN`），对外行为与 0.2.x 等价。
- **客户端槽位**：删除 `settings.plugins.tab` 入口（0.3.0 起该槽位由宿主插件发现页接管），`ui.showPluginsTab` 配置字段与中英文案一并移除；panel 其余入口（边栏 / 设置·导航栏 / 设置·内置插件）保留。
- **回归**：`node --test` 全量 408 用例（407 pass / 1 skipped / 0 fail，与基线一致）；rc.1 实机——`rc1bridge` 面板 profile 启动无插件禁用，`rc1bridge-runtime` 路由健康、RSA 鉴权、esign 关机全通过；新增 `tests/web-routes-auth.test.ts`（fake webServer 断言 13 条路由声明 `auth='anonymous'`）。

## 0.2.1-20261208

能力调用留痕：`chat` / 附件直传 `upload` 写入审计表（`capability.chat` / `capability.upload`，`actor=clientId`、`target=<slug>`；审计写失败只告警，不阻断能力调用）。文档与构建链整理：入口统一到管理台（`utils.html` 已下线）；README 重写并新增「产物一览」；`pnpm build` 检测到管理台 vite 缺失时自动 `npm install --prefix admin-ui`；清理 `client.html` 与相关注释里的死链。form-mate 能力 SDK 升 2.17.0：新增挂载控制句柄（`data-mode="readonly"` / `data-auto-mount="false"`、`hide()` / `show()` / `setEnabled()`），`destroy()` 明确为不可恢复；SDK 指纹随制品更新，业务页面无需 `?fp=`。 首次部署体验：面板在服务 profile 未装插件（`no-plugin`）/ 缺 CLI / 缺插件包时不再只回 501 与一行提示，状态卡直接给出分步引导与可复制的安装命令（探测不到 CLI 或 tgz 时退回占位命令，且仍不代装）；`tools/bundle` 生成器新增 `scripts/first-run.cmd`（检查包完整性 → 幂等初始化 profile → 打印 GUI / 桥服务 / nginx 后续步骤），部署手册与 `--check` 同步固化（缺 first-run、手册未引导到它、或它未串起 init/start-dsh/start-nginx 均判失败）。

**会话工作区归类**：面板新增「会话工作区」卡，按 clientId 把桥接会话归入 `业务桥接 · <clientId>` 项目；打开面板时自动同步未归组会话，也可手动同步/归档未归组会话（归档跳过活跃会话）。
**附件交付结构化**：入站附件落盘名改为强随机 UUID（真实文件名只作展示名与 DSH 附件名）；删除提交提示词里的「本轮附件」目录段落，附件改为以 file 块随消息交付，由 DSH 投影为只读句柄文本，模型直接按句柄读取，不再扫描目录或猜文件名。
**JSON 输出协议与确定性校验闸门**：所有 agent 输出通道强制单个 JSON 对象（thinking / reply / data）；新增 `validate_structured_output` 工具与 gate（未自检 / 坏 JSON / 自检内容与最终文本不一致都会追加修复消息，循环到通过）；SSE done 与回调体携带 `result`；form-mate 能力 2.18.1、SDK 2.18.1、提示词 2.7.0。

## 0.2.0-20261029

详见 [`logs/0.2.0-20261029.md`](logs/0.2.0-20261029.md)
一个包两种角色（P1）：默认入口改为 GUI 面板 `lib/panel.mjs`（不建目录、不开 DB、不起进程），服务本体移到 `./runtime`，浏览器半边走 `./client`；随包 patch 只声明 panel 行。面板提供三个可由 `ui.*` 开关运行期挂载的入口（左侧边栏 / 设置·导航栏 / 设置·内置插件），详情页四卡只读；**不占用** `plugins.tab`（宿主留给发现位），激活改为 `ctx.inject(['webServer'], …)` 延迟注册而非 patch 里 `!!js` 门禁。产品名统一「业务桥接服务」。便携包（P2）的 `dsh-web` 启动器首次运行把随包插件装进 `web` profile，开箱即「纯 web + 自带桥接服务」；启动器把临时目录指向包内 `runtime/tmp`（规避安全软件对系统临时目录的写入拦截，曾有 `spill-local` EPERM 致 `1 entry did not activate`）。修复 `release.mjs` 在 Git Bash 下 tar 误把盘符当远程主机的问题。发布 `dsh-biz-bridge-0.2.0-win-x64` 便携包。

**业务能力平台（P4）**：新增「能力 → 能力版本 → 提示词模板 / SDK 制品」的运行时模型与数据表（SQLite schema v7 增量迁移）。能力以 slug 标识、绑定 client，业务方经 `/bizbridge/cap/<client>/<slug>/chat|upload` 调用；提示词模板与 SDK 制品各自独立版本轴、可自由组合。模板引入**草稿 / 已发布 / 生效**三态：草稿（`published=0`）可编辑；已发布（`published=1`）内容冻结、修改须另存新草稿；生效由能力当前版本引用或 `active_prompt_version` 指针决定，运行时按「生效指针 → 能力当前版本引用 → 最新已发布」解析，草稿不参与运行；多个模板版本可同时处于已发布状态，便于发布前对照与历史回切。新增管理台（`/bizbridge/admin`，scrypt 密码哈希 + 8h 会话 Cookie）管理能力、提示词模板三态、SDK 制品直传/下载、客户端分配与授权、审计日志与 token 用量计量，管理 API 统一为 `POST /bizbridge/api/v1/admin/*`（action 风格）。**SDK 直传**：浏览器端能力 SDK 直接把附件上传到桥接（`data-upload-mode="bridge"`），业务后端不参与文件中转；`sdk.js` 按制品 sha256 指纹锁定（`?fp=sha256:<指纹>`，不符 403 `E_SDK_FINGERPRINT_MISMATCH`，制品过期回 `x-sdk-stale: 1` 触发页面重拉）。数据根统一跟随 `DSH_HOME`（`<DSH_HOME>/dsh-biz-bridge-home/runtime`）；面板按实例流水 + health pid 自证识别「本 home 实例」，端口被另一 `DSH_HOME` 的桥接占用时显示「外部实例」、不接管不启停。管理台资产按请求实时读盘，重新构建产物后无需重启桥接。

## 0.1.5-20261019

详见 [`logs/0.1.5-20261019.md`](logs/0.1.5-20261019.md)
适配 DSH 0.2.1-rc.2：peer 区间升到 `^0.2.1-rc.2`（硬需求）、cordis/schemastery 升到 `^4.0.5`/`^3.18.5`；宿主侧有三处会改变运行语义的变化——`webserver.host` 拒绝 `0.0.0.0`（只接受具体网卡 IP）、凭据解析翻转为 `.credentials.yaml` 优先、skill-office 技能 3→7 且 `assetRoot/node` 变可选；插件侧改 1 处（启动日志 URL 改用 `getOrigin()`，兼容 IPv6 绑定），其余为文档/模板重推；新增「插件 × 0.2.1-rc.2 宿主」真机装载/启动闭环验证，并发布 `dsh-biz-bridge-0.1.5-win-x64` 便携包
**2026-10-20 发布确认**：人工测试通过（测试环境由 0.1.4 迁移配置、无历史数据），已推送 `main` 与标签 `v0.1.5`；详见 [`logs/0.1.5-20261020.md`](logs/0.1.5-20261020.md)

## 0.1.4-20261012

详见 [`logs/0.1.4-20261012.md`](logs/0.1.4-20261012.md)
适配 DSH 0.2.0-rc.2：peer 区间升到 `^0.2.0-rc.2`（该步是硬需求），接口面零差异、功能源码零改动；挂载 DSH 自带 Office 技能（docx/xlsx/pptx 可读）并相应收窄内容不可信策略；便携包新增 `fix-sandbox-acl` 运维脚本与 Office 运行时探测；新增模型配置面（admin 读写本 profile 的 provider 段）且模型目录不再静默吞掉 provider 级失败；新增跨 profile 模型同步（启动时从 dsh-web 的 `web` profile 拉取 provider 段，另有免签名手动触发端点）

## 0.1.3-20260924

详见 [`logs/0.1.3-20260924.md`](logs/0.1.3-20260924.md)
适配 DSH 0.1.7-rc.2：peer 区间升级、官方已移除模型名清理、构建/发布配置版本钉点；`security.denyTools` 改为逐名生效

## 0.1.2-20260920

详见 [`logs/0.1.2-20260920.md`](logs/0.1.2-20260920.md)
附件双向转接 + 安全强化（SSRF 字节级判定含映射写法、`callback_url` 内网拦截、敏感文件排除、内容不可信声明、工具限制与会话沙箱模式、错误脱敏、存量库增量迁移）

## 0.1.1-20260912

详见 [`logs/0.1.1-20260912.md`](logs/0.1.1-20260912.md)

## 0.1.0-20260911

详见 [`logs/0.1.0-20260911.md`](logs/0.1.0-20260911.md)
基线V0.1.0

## 0.1.0-20260910

详见 [`logs/0.1.0-20260910.md`](logs/0.1.0-20260910.md)

## 0.1.0-20260909

详见 [`logs/0.1.0-20260909.md`](logs/0.1.0-20260909.md)

## 0.1.0-20260908

详见 [`logs/0.1.0-20260908.md`](logs/0.1.0-20260908.md)

## 0.1.0-20260907

详见 [`logs/0.1.0-20260907.md`](logs/0.1.0-20260907.md)

## 0.1.0-20260905

详见 [`logs/0.1.0-20260905.md`](logs/0.1.0-20260905.md)
