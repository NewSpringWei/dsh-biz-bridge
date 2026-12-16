# 上下文录入台（测试用 MCP Server）

用于 `dsh-biz-bridge` 集成测试的本机 MCP Server：同一端口同时提供真实 MCP 端点和带录入界面的规则管理台。**仅监听 `127.0.0.1`、仅测试用、数据只存内存**，不连接真实业务系统，不读取或记录凭证值。

## 启动

```bash
# 在 code 目录下（Node 24+，使用 code/node_modules 中已有的官方 @modelcontextprotocol/sdk）
node tools/context-input-server/server.ts --port 18083

# 或在 POC 根目录使用便携包内置 Node 的便捷脚本（与已声明的来源地址 18083 对齐）
poc\start-context-input-server.cmd
```

- 录入台页面：<http://127.0.0.1:18083/>
- MCP 端点：`http://127.0.0.1:18083/mcp`（工具名 `get_context`，入参契约来自 `src/biz/context-contract.ts`）
- `--port <n>` 默认 18083（`0` 表示随机空闲端口）；`--host` 仅接受 `127.0.0.1`；`--help` 查看用法。
- 端口被占用时退出码 1；CLI 参数错误退出码 2；启动后 stdout 第一行输出 `CONTEXT_INPUT_SERVER_LISTENING <url>`。
- 规则只存在内存中，重启后恢复三条内置样例；实现为单文件 `server.ts` + 静态页面 `ui.html`，无构建步骤。

## 录入台用法

1. 打开 <http://127.0.0.1:18083/>，左侧表单填写规则名称、过滤条件（`clientId` / `capabilitySlug` / `bizId` / `sessionId`）、优先级与上下文正文，点击「保存规则」（或 `Ctrl+Enter`）。列表中的内置规则可「编辑」「复制为我的规则」「删除」，「恢复内置样例」会移除自定义规则并还原三条样例。
2. 桥接侧在能力的开放关系（grant）上配置上下文来源为 `http://127.0.0.1:18083/mcp`、工具 `get_context`、`enabled=true`。POC 副本的 `trustedOrigins` 已包含 `http://127.0.0.1:18083`，并已为 `hc-approval` 与 `hc-travel` 的 `form-mate` 写入该来源（`onFailure=block`）。
3. 在业务页面（`http://127.0.0.1:18086/t1/` 或 `/t2/`）打开右下角「填表助手」发送消息。桥接调用 `get_context` 时按规则返回正文并注入模型上下文；回到录入台右侧「最近 MCP 调用」可看到本次调用的身份、业务标识、命中规则与返回字节数（每 2 秒自动刷新）。

### 内置样例

| 规则 | 过滤条件 | 优先级 | 用途 |
| --- | --- | --- | --- |
| `hc-travel 差旅报销样例` | `clientId=hc-travel`、`capabilitySlug=form-mate` | 10 | 差旅报销 11 个字段（张明 / 市场部 / 北京→哈尔滨 等），配合 test2 演示按业务上下文回填 |
| `hc-approval 工程建设项目样例` | `clientId=hc-approval`、`capabilitySlug=form-mate` | 10 | 建设项目登记上下文（项目名称、建设单位、统一社会信用代码、地址、面积、高度、负责人等），配合 test1 |
| `通用兜底样例（不限身份）` | 无过滤条件 | 0 | 任何调用未命中更具体规则时返回通用状态文本 |

录入台「载入样例」可把差旅报销样例载入表单；新建规则默认预填 `hc-travel / form-mate`、优先级 100。

## 匹配规则

- 仅匹配**已启用**（`enabled=true`）的规则；四个过滤字段留空表示不限。
- 过滤值支持**末尾 `*` 前缀匹配**（如 `bizId=POC-*` 匹配 `POC-ABC`）；`*` 只能出现在末尾，其他位置为非法输入；`*` 等价于不限。
- 多条规则命中时依次比较：`priority` 大者优先 → 非空过滤条件个数多者优先 → `updatedAt` 较新者优先。
- `get_context` 入参经共享契约 `validateContextToolInput` 校验（`clientId`、`capability { slug, name }`、`sessionId`、`bizId`、`credentials` 五字段，拒绝额外字段）。
- 命中规则：返回规则正文（原样、纯文本，不裁剪不改写）；无规则命中：MCP 工具返回成功但 `content: []`（桥接视为 `empty`）；入参非法：`isError: true` 且文本以 `INVALID_ARGUMENTS:` 开头；未知工具：`isError: true`。

## HTTP API（录入台自用，同源）

| 方法与路径 | 说明 |
| --- | --- |
| `GET /api/state` | 返回 `{ server, toolName, rules, calls }`；`calls` 最多保留最近 100 条 |
| `POST /api/entries` | 新建或更新规则。新建不带 `id`，返回 `201 { entry, created: true }`；带已有 `id` 为更新，返回 `200 { entry, created: false }`；未知 `id` 返回 404 |
| `DELETE /api/entries/:id` | 删除规则，返回 `{ ok: true, deleted }`；不存在返回 404 |
| `POST /api/reset` | 移除所有自定义规则并恢复三条内置样例；调用记录保留 |

规则字段：`name`（去首尾空格后 1–80 字符）、`clientId` / `capabilitySlug` / `bizId` / `sessionId`（字符串，去首尾空格后最长 200 字符，不含控制字符）、`priority`（整数 -10000–10000，默认 100）、`enabled`（布尔，默认 true）、`text`（去空白后非空，UTF-8 最大 256 KiB）。错误返回非 2xx JSON `{ error: "..." }`。

## 日志与隐私

- 每次 `get_context` 调用向 stdout 写一行 `CONTEXT_INPUT_CALL <json>`：时间、工具名、`clientId`、`capabilitySlug`、`bizId`、`sessionId`、命中规则 `ruleId` / `ruleName`、`status`（`ok` / `empty` / `invalid_arguments`）、返回字节数、耗时。
- **不记录 `credentials`、Cookie、Authorization 等凭证值，也不记录上下文正文**；`/api/state` 的 `calls` 同样只含元数据。请求体上限：MCP 4 MiB、API 512 KiB；超出返回 413。
- 测试服务不连接任何外部地址、不写磁盘；仅支持 `tools/list` 与 `tools/call`（`get_context`），MCP 为有状态 Streamable HTTP（每个客户端 `initialize` 分配 `Mcp-Session-Id`）。
- 仅用于本机联调，不应暴露到非回环网络或当作生产业务服务。

## 自动化测试

`tests/context-input-server.test.ts` 覆盖规则校验、匹配优先级/通配/停用、CLI 参数、HTTP API、真实 MCP 客户端调用、日志不泄露凭证与正文、优雅关闭后端口可复用；已加入 `package.json` 的 `test` 列表。

```bash
node --test --test-isolation=none tests/context-input-server.test.ts
```

自动化场景测试服务见同目录上层的 `tools/context-test-server/`（按 `bizId` 前缀返回固定场景，不提供录入界面）；本服务器用于手工交互与可视化集成联调，二者互不依赖。
