# form-mate SDK（填表助手）

浏览器端制品，引入一个 `<script>` 即在页面上挂一个「填表助手」按钮：点击后把业务上下文发给桥接系统，流式把模型返回的内容显示出来。

当前是**主干 + 附件直传 + B1 钩子 + 挂载控制**（v0.2.1，制品 2.18.1；2.18.1 修复旧页面带 `?fp=` 时的指纹误判）：点按钮 → 流式出字 → **回填页面**；输出走桥接的 JSON 输出协议（thinking/reply/data），SDK 兼容旧三段式文本；附件由 SDK 直接上传桥接，不经业务系统后端。页面只需提供两个钩子函数，抓取与回填都不用碰 SDK 内部。面板、消息流、中止/重试仍在后续分支（见 `capabilities/README.md` 的分支队列）。

## 引入

```html
<script
  src="https://<桥接地址>/bizbridge/cap/<client>/form-mate/sdk.js"
  data-biz-id="BIZ-123"
  data-session-id="SESSION-1"
  data-upload-mode="bridge"></script>
```

- 页面**不需要** `?fp=`：桥接下发 sdk.js 时把当前制品指纹注入 SDK 内部，chat/upload 由 SDK 自己携带，业务页面与业务后端都无感。旧页面带 `?fp=` 仍兼容；与当前制品不符时返回 200 + `x-sdk-stale: 1`（SDK 自愈重取脚本）
- `data-biz-id` 可选初始值；真正发请求的 biz_id 由业务系统提供（钩子 `getBizId` 每轮现取，或 `send({ bizId })`）
- `data-session-id` **必填**；业务系统在渲染页面时生成，刷新页面换新、页面内多轮复用；SDK 不生成、不兜底
- `data-payload` 可选，JSON 字符串，作为初始 payload
- `data-upload-mode` 可选：`bridge` 表示附件由 SDK 直传桥接（推荐，见下节）；缺省 `business` 沿用页面 `data-upload-url` 的旧上传方式
- `data-mode="readonly"` 可选：脚本加载但**不挂载**（不建 DOM、不发请求、不建界面），等业务显式 `mount()`；见「挂载责任」
- `data-auto-mount="false"` 可选：同上，等价写法

挂载后：

```js
const sdk = window.__bb_formMate

// 用默认实例（脚本加载时就挂好了按钮）
sdk.instance.on('done', ({ text }) => console.log(text))

// 或者自己建一个（同一个页面可以挂多个，但每实例一个按钮）
const one = sdk.create({ bizId: 'BIZ-456', sessionId: 'SESSION-456', container: document.querySelector('#box') })
await one.send({ payload: { formId: 'leave', values: { days: '3' } } })
```

## 挂载责任（业务页面决定）

是否挂载由业务页面决定，SDK 不做任何业务判断（不认审核状态、单据类型、权限位）：

- **首选：不该挂就整块不输出**——连 `sdk.js` 都不加载，页面上没有按钮、宿主，也不会发请求：

  ```jsp
  <%-- 只读态 / 无权限 / 非目标页面：连脚本都不输出 --%>
  <c:if test="${editable && hasPermission}">
    <script
      src="https://<桥接地址>/bizbridge/cap/<client>/form-mate/sdk.js"
      data-biz-id="BIZ-123"
      data-session-id="SESSION-1"></script>
  </c:if>
  ```

- **懒加载兜底：`data-mode="readonly"`**——页面必须统一引入脚本、但当前不应显示时使用：脚本执行后不建 DOM、不发请求，只暴露 `window.__bb_formMate`；业务判断可挂载时调用 `window.__bb_formMate.instance.mount()`（或在允许时用 `sdk.create({...})` 另建实例）
- 同页重复引入 `sdk.js` 只保留第一个实例与一个宿主；`hide()` 之后再引入也不会重复挂载

## 隐藏与销毁：hide() / show() / destroy()

| | `hide()` | `destroy()` |
|---|---|---|
| 界面 | 隐藏宿主（DOM 保留） | 移除宿主 |
| 对话历史与附件 | 保留 | 丢弃 |
| 进行中的请求 | 中止，但不报错、不发 `error` | 中止 |
| 能否恢复 | `show()` / `mount()` 恢复后可继续发 | 不能，`send()` 返回 `E_DESTROYED` |
| 事件订阅 | 保留 | 清空 |

- `setEnabled(true/false)` 等价于 `show()` / `hide()`；`instance.enabled` 读当前状态
- 页面内切换「可编辑 / 只读」用 `hide()` / `show()`，不要 `destroy()`：后者是终结态
- `hide()` 只设宿主的 `hidden` / `display:none`，不碰业务 DOM，也不清消息与附件

## 附件：bridge 直传

页面选中的文件由 SDK 自己上传，业务后端不参与：

- 上传端点：`POST /bizbridge/cap/<client>/<slug>/upload?name=<文件名>`；指纹与 SDK 版本等请求头由 SDK 内部携带，业务侧无需设置；响应 `{ ok, id, name, mime, bytes, sha256 }`
- 上传 id 在桥接进程内存暂存（TTL 30 分钟、最多 200 条），只对**同一 client** 的 `chat` 有效；跨 client 引用会被拒（400），超时后需重新上传
- `chat` 的 BFF 里附件用 `{ type, id, name, mime }` 引用上传 id；`business` 模式则用 `{ type, uri, name, mime }` 引用业务系统的地址

业务后端因此无需实现上传接口，页面只要给用户一个选文件的入口（SDK 内置输入框）。

## 语音输入（麦克风按钮）

SDK 输入区的麦克风按钮已接入语音转文字（平台基础服务，不是独立能力）：

- 点击麦克风开始录音，再点一次停止；浏览器 `getUserMedia` 需要 **HTTPS 或 localhost**，首次使用需允许麦克风权限。
- 录音在浏览器内转成规范 WAV（16 kHz、单声道、PCM16），SDK 内部调用 `POST /bizbridge/cap/<client>/<slug>/speech`（`bff/req/1` 外层 + `audio`；带指纹并经业务 `authorize`，与 `/chat` 同口径）。
- 识别出的文字**插入输入框当前光标处**，与手打文字一起保留；**不会自动发送**。用户可修改后再按 Enter/发送，附件照旧一起走 `/chat`。
- 不落盘音频、不产生任务、不写会话；识别状态显示在面板底部提示行；`hide()` / `destroy()` / 收起面板会取消录音或终止进行中的识别。
- 权限被拒、浏览器不支持、识别服务未启用、录音过长等错误在对话面板显示；文案由 `labels` 注入，可用 `labels.voice*` 覆盖。
- 语音识别服务由桥接的 `biz.speech` 配置与宿主 DSH「语音输入」插件决定（见 [`../../docs/config.md`](../../docs/config.md)）；服务未启用时返回 503 `E_SPEECH_UNAVAILABLE`。

## 回填：两个钩子（B1）

页面只写两个函数，其余交给 SDK（触发、组包、SSE、异常兜底）：

```html
<script src="poc.js"></script><!-- 先定义钩子 -->
<script
  src="https://<桥接地址>/bizbridge/cap/<client>/form-mate/sdk.js"
  data-biz-id="BIZ-123"
  data-session-id="SESSION-1"></script>
```

```js
// poc.js
window.__bbFormMateHooks = {
  // 发送前现抓页面状态，作为 payload（显式 send({ payload }) 时以显式值为准）
  getContext: () => ({ formId: 'leave', fields: { days: '3' } }),

  // 收尾后拿模型正文回填；返回值决定面板下方提示
  applyResult: (text, { taskId }) => {
    const data = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1))
    fillForm(data.fields)
    return { note: '已回填 4 个字段' }   // 也支持返回字符串；返回 false 表示未应用
  },
}
```

- 钩子也可在 SDK 之后注册：`window.__bb_formMate.setHooks({ ... })` 或 `instance.setHooks({ ... })`
- `getContext` 抛错 → 本次不发请求，`E_HOOK_FAILED`
- `applyResult` 抛错 → **本次仍算成功**，只在面板提示失败原因（回填失败不掩盖请求结果）

## 入参

业务提供：

| 字段 | 必填 | 说明 |
|---|---|---|
| `bizId` | 是 | 业务单据标识，`^[A-Za-z0-9_-]{1,128}$`；业务系统提供（`getBizId` 每轮现取或 `send({ bizId })`），缺则 `E_NO_BIZ_ID`，拦截不发请求 |
| `payload` | 否 | 不透明 JSON，原样进 `bff/req/1` 的 `payload`，由能力模板消费 |
| `sessionId` | 是 | 页面会话标识，业务系统在初始化时提供（如 `data-session-id`）；SDK 不生成、不兜底，缺则 `E_NO_SESSION_ID`，拦截不发请求 |
| `container` | 否 | 挂载容器，缺省 `document.body` 右下角 |
| `labels` | 否 | 文案覆盖，如 `{ trigger: '帮我填' }` |
| `hooks` | 否 | `{ getContext?, applyResult? }`，见上节；也可用全局 `window.__bbFormMateHooks` |

SDK 自动推导：`origin`、`client`、`slug`（来自脚本地址）；制品指纹与版本由桥接下发 SDK 时注入，页面无感；另有请求地址、`version`、触发器与输出区 DOM。

## 输出

实例方法：`send(input?)`、`on(event, fn)`、`off(event, fn)`、`hide()`、`show()`、`setEnabled(bool)`、`mount()`、`destroy()`
只读属性：`state`（`idle`/`sending`/`streaming`）、`enabled`、`sessionId`、`chatUrl`

事件：

| 事件 | 载荷 |
|---|---|
| `start` | `{ taskId }` |
| `chunk` | `{ text }`（增量） |
| `done` | `{ text, taskId, applied? }`；`applied = { ok, note }` 是 `applyResult` 的结果 |
| `error` | `{ code, message, retryable }` |

`send()` 返回 `{ ok: true, text, taskId, applied? }` 或 `{ ok: false, error }`。

## DOM 副作用白名单

只做五件事：注入触发器、注入输出区、更新文本与按钮状态、切换宿主可见性（`hide()`/`show()`）、`destroy()` 清理。

**不碰**业务表单、业务样式、`localStorage`、`cookie`、路由、`document.title`。

## 构建

```bash
# 只构建 SDK 产物（开发时快速验证）
node capabilities/form-mate/sdk/build.mjs

# 构建 + 发布到桥接（构建、上传制品、保存提示词、发布版本一次完成）
node scripts/publish-capability.mjs --slug form-mate
```

产物 `capabilities/form-mate/sdk/dist/sdk.js`（IIFE，es2018，minified，约 32 KB）。esbuild 复用 `admin-ui/node_modules` 里那份，不额外引依赖。版本口径与发布参数见 `capabilities/README.md`。

## 目录

```
capabilities/form-mate/
├── capability.json         # 能力元数据：slug / 名称 / 认证模式 / 版本 / 构建入口 / 提示词文件
├── SKILL.md                # 静态系统指令：通用 Skill 协议（YAML frontmatter + Markdown 正文）
├── prompt/
│   └── user.md             # 运行期用户模板（{{bizId}} / {{payload}}；bridge 私有）
├── README.md               # 本文件
└── sdk/
    ├── src/index.js            # 装配点：全局名、文案、script data、钩子 → 实例
    ├── src/protocol/           # 协议层：bff/req/1 组包、SSE、上传、错误码
    ├── src/capability/         # 能力层：端口 + 七阶段管道 + form-mate profile
    ├── src/render/             # 渲染层：Shadow DOM 触发器与面板
    ├── src/shared/             # 共享错误类型
    ├── build.mjs               # esbuild 打包
    └── dist/sdk.js             # 产物（发布脚本上传到桥接系统）
```

SDK 源码归本能力所有：改这里只影响 form-mate。三层结构与端口说明见 `capabilities/README.md`。
