# 安全边界

## 前提：面向可信业务系统

本插件面向**可信的业务系统**——持有 client 私钥、通过签名认证接入的集成合作方。
它不是用来隔离不可信调用方的：**对不可信的业务系统无法做出完整防护**，本插件也不以此为目标。

```
业务系统(可信合作方) ──HTTP──▶ 桥接插件(本仓库) ──DSH API──▶ DSH Agent ──▶ 文件系统 / 网络
                                入口校验 + 能力约束          运行时沙箱（部署侧）
```

**通道可信，但内容不一定可信**：业务系统是可信的转发者，它递过来的文本与文件却可能来自
更上游（终端用户上传、第三方文档）。因此插件仍然做内容层防护——防的是**注入到内容里的指令**，
不是业务系统本身。

据此，入口校验的定位是四件事，而非"防住不可信方"：

1. **防误用**：参数、体量、URI 写错时早失败、给明确错误，而不是让 agent 去做错事；
2. **防跨租户串用**：多个可信合作方之间不互相可见（这是可信方之间仍然需要的边界）；
3. **防插件被当跳板**：可信方被攻破或配置失误时，不至于借插件探内网、读宿主；
4. **纵深**：以上之外的意外一律往安全侧收敛（默认拒绝）。

## 一、插件负责的部分

| 防护 | 说明 | 配置 |
|------|------|------|
| 请求签名（平台 API） | `/bizbridge/api/v1/*` 走 RSA-SHA256 + 时间戳窗口 + nonce 防重放；未知 client 401 | `auth` |
| 权限隔离 | `stream`/`callback`/`admin` 三类 scope；跨 client 读写 403/404 | `auth.clients[].scope` |
| 方法/协议 | 业务接口仅 POST；URI 仅 `http(s)` | 内置 |
| SSRF | 拒绝内网/环回/链路本地地址，判定在 IP 字节层（含 IPv4 映射、NAT64、6to4）；重定向逐跳校验；同样约束 `callback_url` | `attachments.denyInternalHosts`、`maxRedirects` |
| 附件体量 | 单请求条数、单文件与总字节上限 | `attachments.maxItems` 等 |
| 路径越界 | 账本相对路径必须落在该 client 工作目录内；文件名净化 | 内置 |
| 下载鉴权 | 仅账本登记过的附件可下载，按 client 归属校验 | 内置 |
| 出站防泄露 | 默认排除密钥类文件（目录 + glob） | `attachments.outbound.exclude`、`sensitivePatterns` |
| 出站完整性 | 登记时记 SHA256，下载时校验，内容变更即拒绝 | 内置 |
| 错误脱敏 | 对外错误不含内部会话 ID | 内置 |
| 内容不可信声明 | 写入 agent 系统提示词（稳定指令层），不逐条追加到用户消息；明确会话级读取软约束：只读写本会话工作区与本会话给出的附件句柄，禁止浏览其他会话/其他 client/桥接 runtime/共享附件库（文本层，非硬边界） | `security.policySection` |
| 工具限制 | 在桥接会话作用域内移除指定工具能力 | `security.denyTools` |
| 沙箱模式 | `read-only` 时 DSH 拒绝该会话的一切写入与删除；依赖宿主提供 `sandboxPolicy` 服务，缺失时只告警、不生效 | `security.sandboxMode` |
| 出站凭证最小化 | authorize / speech / MCP 上下文共用同一剥离规则：去掉 `bizbridge_admin` 管理台 Cookie、内部协议头与 `x-bridge-request-id`；authorize 不跟随重定向（3xx 按拒绝） | 内置 |
| 上传暂存配额 | 能力上传进程内暂存：单 client ≤64 MiB、全局 ≤256 MiB、≤200 条、TTL 30 分钟；超限 413，不额外要求业务 authorize | 内置 |
| 输出窄规则观察 | 最终 JSON 命中本系统 runtime/安装路径或 PEM 私钥标题时，记 `output-guard` 日志（仅规则名与计数，`mode=observe`），不修改、不拦截回复 | 内置 |

> **范围**：上表的「请求签名」只覆盖平台 API（`/bizbridge/api/v1/*`）。能力平台 `/bizbridge/cap/...` 路由不做 RSA 验签——`clientId` 取自请求自报（`body.clientId` / 路径段 / `x-client-id`），授权只靠 client 有效 + 客户端分配（grant）+ 制品指纹匹配。

后三项注册在每个桥接会话自己的作用域（`agent.ctx` / 会话事件）上，不影响同进程的其它 agent。
其中**工具限制与沙箱模式是能力型约束**（不看模型是否配合），内容声明只是文本层纵深。

## 二、插件不负责的部分

- **读边界**：DSH 的读操作在**所有**沙箱模式下都不受边界限制
  （`fs-sandbox`：*Reads pass through untouched: every mode permits reading*）。
  插件**无法**把"读"限制在本 client 工作空间内。
- **危险操作确认**：递归删除、批量覆盖等没有内置的人机确认。
- **模型行为**：内容注入的最终防线仍是模型判断，不可量化、不可依赖。

## 三、能力平台威胁模型

能力平台（P4）在 RSA 平台 API 之外多出两类主体与两类“可执行/可决定行为”的资产，威胁面不同：

| 主体 / 资产 | 说明 |
|---|---|
| 管理员 | 经 `/bizbridge/admin` 管理台登录（密码哈希换会话 Cookie），或持 `admin` scope 的 RSA client |
| 业务客户端 | 调用 `/bizbridge/cap/<client>/<slug>/chat|upload`；**该路由不做 RSA 验签**，client 段由请求方自报；能调哪些能力还受**客户端分配（grant）**与制品指纹约束 |
| SDK 制品 | 会被业务前端**浏览器执行**的 `sdk.js`（按能力 × 版本落盘），是代码而非数据 |
| 提示词模板 | 直接决定 agent 的角色与输出，是可信配置资产；与 SDK 制品各自独立版本轴 |
| 用量与审计 | token 计量与管理操作审计，是成本控制与事后追责的依据 |

| 威胁 | 对策 | 位置 |
|------|------|------|
| 管理面未授权访问 | 密码只存 scrypt 哈希；登录成功发 `HttpOnly` 会话 Cookie（默认 8h）；**哈希为空即不开放密码登录**（fail-closed），只认 `admin` scope 的 RSA client；管理面所有写操作都是 `POST` | `biz.adminPasswordHash`、`biz.sessionTtlMs` |
| 管理台被直接暴露公网 | 默认监听 `127.0.0.1`；对外时前置 TLS 反代并加访问控制，不要把服务端口直接映射公网 | `webServer.host/port`、部署侧 |
| 恶意 / 误投 SDK 制品 | 制品上传有 2 MiB 上限；`sdk.js` 由桥接在**下发时注入已发布制品的 sha256 指纹**（页面不感知、不需要 `?fp=`），chat/upload 由 SDK 内部携带并与生效制品比对；旧指纹访问回 200 + `x-sdk-stale: 1`（自愈重拉脚本，由 SDK 触发页面重拉），携带不符指纹的 chat/upload 才 403 `E_SDK_FINGERPRINT_MISMATCH` | `biz.artifactMaxBytes`、制品指纹 |
| 提示词模板被误改 / 无法追溯 | 三态冻结：草稿可编辑；已发布内容**不可修改**，要改须另存新草稿；生效指针只能指向已发布版本且可回切；所有管理操作落审计（actor / 动作 / 对象 / 时间） | 管理台、`biz_prompt`、审计表 |
| 业务方越权调用他人能力 | 能力需显式客户端分配（grant）且 client 状态有效；阻断式 authorize 回调超时按**拒绝**处理（fail-closed），不默认放行。`/cap` 路由的 client 段仅用于定位，不代表验签身份（该路由不做 RSA 验签，见上） | `capability-grant`、`biz.authorizeTimeoutMs` |
| 回调地址被用作探针 | `callback_url` 出站遵守入站同一套 SSRF 规则：拒绝内网 / 环回 / 链路本地（含 IPv4 映射、NAT64、6to4 写法），重定向逐跳校验；内网联调需显式放开 | `attachments.denyInternalHosts`、`allowInternalCallbackHosts`、`maxRedirects` |
| authorize 地址被用作探针 | `authorize_url` 当前**不做 host 校验**（内网 / 环回地址同样放行），需在网络层限制其可达范围 | 部署侧 |
| 上下文注入被伪造 / 越界取数 | 上下文来源只能由管理员在（能力 × client）开放关系上配置，取数由桥接直接向业务系统后端的 MCP Server 发起（不走浏览器拼接，不转发 BFF 的 payload/text/attachments 全量）。出站仅 `http(s)`，origin 必须与 `client.authorize_url` 同源或命中 `biz.context.trustedOrigins`；默认拒绝私网 / 回环 / 链路本地解析结果，每次请求解析并固定 DNS、校对全部地址，禁重定向、禁环境代理、不自动解压 | `biz.context.trustedOrigins`、`allowPrivateAddresses`（默认 `false`）、`mcp-outbound.ts` |
| 业务上下文中的提示注入 | 上下文原文被当作**数据**而非指令：放在普通提示词区（渲染后的模板之后、用户输入之前），不进入 system 指令位、不参与模板渲染、不改写 `SKILL.md` 正文或用户模板；固定泛化说明 + 每次随机的 128-bit nonce 边界包裹，检测 nonce 撞原文即重试。**这只是纵深**：可信来源仍可能返回含用户可控字段的文本（备注、评论等），最终防线仍是模型判断 | `buildContextSection`、`biz.context.maxBytes`、`security.policySection` / `denyTools` / `sandboxMode` |
| 上下文快照 / 日志泄露 | 仅 `ok` 快照保存一份原文，其余为 NULL；快照按保留天数 / 行数 / 容量上限在启动与每日清理；运行日志、审计只记元数据（requestId、标识、耗时、字节、outcome、errorKind、状态码、来源 origin），不记原文、凭证或 URL 查询串 | `biz.context.snapshot*`、`data/backups/` |
| 上下文取数携带管理台凭证 | 透传凭证仅 `authorization`、`cookie` 与非内部 `x-*`；上下文取数前剥离桥接管理台会话 Cookie `bizbridge_admin` 与内部头，`credentials` 只放在 MCP 工具参数中、不出现在 URL / 日志 / 审计 | `outbound-credentials.ts`、`mcp-context-client.ts` |
| 能力链路的内容注入 | 模板是可信配置，但**用户输入与附件仍按不可信处理**——内容不可信声明与工具 / 沙箱约束在能力会话同样生效 | `security.policySection`、`denyTools`、`sandboxMode` |
| 成本失控 | token 用量按能力 / client 计量并落库，管理台可查；撤销某能力的客户端分配即可收敛调用面 | 用量表、grants |

**边界**：管理台是**单管理员模型**（一个密码哈希 / 一批 admin client），没有角色细分。需要多人分级
管理时，在上层网关做鉴权，或为不同管理员各配一个 `admin` scope 的 RSA client，并按 clientId 区分审计。

### 上下文拓展接口（上下文注入）的前提与残余风险

- **防注入，不是靠"数据保密"**：业务上下文数据可以按用户权限展示给用户，也可以按部署策略入库存档；之所以要求它只来自业务系统后端、而不是由浏览器端拼接后随请求带上，是因为浏览器输入（包括 BFF `payload`、用户文本、附件与 SDK hook）处在用户可控的低信任边界，能自由拼装"上下文"就等于给提示注入开了合法入口。桥接因此只信任管理员配置的业务后端 MCP 来源返回的数据。
- **可信来源不等于内容无注入**：业务系统返回的字段可能包含最终用户可填写的备注、评论或第三方内容；业务后端应只返回当前对象、当前调用身份有权查看且必要的数据，并自行控制这些字段。桥接的 nonce 边界、泛化说明与"不可当指令"声明属于文本层纵深，`security.policySection` 可被部署关闭、`denyTools` 默认为空，不能宣称消除注入；对带上下文的能力，建议按下方第 3 项收紧工具与沙箱。
- **对象级授权仍由业务后端负责**：`clientId` / `bizId` / `sessionId` / 凭证均来自调用方，不是桥接签发的授权凭证。MCP 业务工具必须独立验证传入的凭证，并校验其对 `bizId` / `sessionId` 所指对象的访问权；不满足时返回工具错误即可被桥接按 `block` / `skip` 语义处理。
- **原文快照的保存**：默认仅保存一份 `ok` 原文，受保留期（默认 30 天）、行数（5 万）与容量（200 MiB）约束，与其他业务数据同处 SQLite（访问面同现有能力平台数据）；不需要长期留存的部署可调小 `biz.context.snapshotRetentionDays` 等参数。管理 API 的 `snapshots` 只读查询不返回原文。

## 四、部署侧建议

1. **运行时沙箱**：把插件与 DSH 放进独立容器 / 低权限账户；只挂载必要目录——
   这是唯一能真正关住"读"的一层，也是可信方被攻破时的兜底。
2. **收紧出网**：插件出站包括业务方 `authorize`、上下文 MCP Server、拉取附件与投递回调；按合作方实际域名/地址做出口白名单。`biz.context.trustedOrigins` 只列必要来源，生产环境保持 `allowPrivateAddresses: false`（仅在可信内网部署或本地联调时显式放开）。
3. **开启能力约束**：

   ```yaml
   security:
     sandboxMode: read-only                          # 不让改、不让删
     denyTools: [bash, pwsh, web_search, web_fetch]  # 移除执行与出网能力
   attachments:
     outbound:
       enabled: false                                # read-only 下产物必然为空
   ```

4. **凭据与文档分离**：client 公钥放 `<runtime>/clients/<clientId>.pem`（插件只读公钥）；
   私钥留在业务方本机，不要与说明文档同目录明文存放。
5. **监听面**：默认 `127.0.0.1`；需对外时把 `host` 改成本机网卡的具体 IP 字面量并配防火墙
   （**DSH 0.2.1 起通配地址 `0.0.0.0` 会在加载期被拒**）。
6. **管理台不直接暴露公网**：管理台默认与管理 API 同端口。对外只开放业务接口所需路径，
   管理面走内网 / 跳板机或反代白名单；管理员密码用 scrypt 哈希落盘，不要沿用联调用的简单密码。
7. **审计与用量要备份**：管理操作审计与 token 用量都在同一个 SQLite 里；按部署的数据保留策略
   一起备份，事故追溯与成本结算都依赖它。

字段细节见 [`config.md`](config.md) §security；接口层语义见 [`api.md`](api.md) §14。
