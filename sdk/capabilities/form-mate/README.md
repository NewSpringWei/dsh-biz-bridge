# form-mate SDK（填表助手）

浏览器端制品，引入一个 `<script>` 即在页面上挂一个「填表助手」按钮：点击后把业务上下文发给桥接系统，流式把模型返回的内容显示出来。

当前是**主干 + B1 钩子**（v0.2.0）：点按钮 → 流式出字 → **回填页面**。页面只需提供两个钩子函数，抓取与回填都不用碰 SDK 内部。面板、消息流、中止/重试仍在后续分支（见根目录 `sdk/README.md` 的分支队列）。

## 引入

```html
<script
  src="https://<桥接地址>/bizbridge/cap/<client>/form-mate/sdk.js?fp=sha256:<指纹>"
  data-biz-id="BIZ-123"></script>
```

- `?fp=` 必填，必须与该能力**当前已发布制品**的 sha256 一致，否则 403
- `data-biz-id` 可选；页面里也能在调用时再给
- `data-payload` 可选，JSON 字符串，作为初始 payload

挂载后：

```js
const sdk = window.__bb_formMate

// 用默认实例（脚本加载时就挂好了按钮）
sdk.instance.on('done', ({ text }) => console.log(text))

// 或者自己建一个（同一个页面可以挂多个，但每实例一个按钮）
const one = sdk.create({ bizId: 'BIZ-456', container: document.querySelector('#box') })
await one.send({ payload: { formId: 'leave', values: { days: '3' } } })
```

## 回填：两个钩子（B1）

页面只写两个函数，其余交给 SDK（触发、组包、SSE、异常兜底）：

```html
<script src="poc.js"></script><!-- 先定义钩子 -->
<script
  src="https://<桥接地址>/bizbridge/cap/<client>/form-mate/sdk.js?fp=sha256:<指纹>"
  data-biz-id="BIZ-123"></script>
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
| `bizId` | 是 | 业务单据标识，`^[A-Za-z0-9_-]{1,128}$`；缺则 `E_NO_BIZ_ID`，不发请求 |
| `payload` | 否 | 不透明 JSON，原样进 `bff/req/1` 的 `payload`，由能力模板消费 |
| `sessionId` | 否 | 缺则生成 `bb-<随机>`，实例内复用 |
| `container` | 否 | 挂载容器，缺省 `document.body` 右下角 |
| `labels` | 否 | 文案覆盖，如 `{ trigger: '帮我填' }` |
| `hooks` | 否 | `{ getContext?, applyResult? }`，见上节；也可用全局 `window.__bbFormMateHooks` |

SDK 自动推导：`origin`、`client`、`slug`、`sdkFingerprint`（全部来自脚本地址）、请求地址、`version`、触发器与输出区 DOM。

## 输出

实例方法：`send(input?)`、`on(event, fn)`、`off(event, fn)`、`destroy()`、`mount()`
只读属性：`state`（`idle`/`sending`/`streaming`）、`sessionId`、`chatUrl`

事件：

| 事件 | 载荷 |
|---|---|
| `start` | `{ taskId }` |
| `chunk` | `{ text }`（增量） |
| `done` | `{ text, taskId, applied? }`；`applied = { ok, note }` 是 `applyResult` 的结果 |
| `error` | `{ code, message, retryable }` |

`send()` 返回 `{ ok: true, text, taskId, applied? }` 或 `{ ok: false, error }`。

## DOM 副作用白名单

只做四件事：注入触发器、注入输出区、更新文本与按钮状态、`destroy()` 清理。

**不碰**业务表单、业务样式、`localStorage`、`cookie`、路由、`document.title`。

## 构建

```bash
node sdk/capabilities/form-mate/build.mjs
```

产物 `dist/sdk.js`（IIFE，es2018，minified，约 10 KB / gzip ≈ 3.5 KB）。esbuild 复用 `admin-ui/node_modules` 里那份，不额外引依赖。

## 目录

```
form-mate/
├── vendor/bizbridge-sdk/   # 本能力自己的一份内核副本，可任意改，不影响其它能力
│   ├── index.js            # 自举 + 实例 + 事件
│   ├── request.js          # bff/req/1 组包 + fetch + SSE 解析
│   ├── ui.js               # Shadow DOM 触发器与输出区
│   └── errors.js           # 错误码与后端码映射
├── src/sdk.js              # 本能力入口：全局名、按钮文案、script data 读取
├── build.mjs               # esbuild 打包
├── dist/sdk.js             # 产物（上传到桥接系统）
└── README.md
```

`vendor/` 是从上层模板复制来的，复制之后归本能力所有：改这里只影响 form-mate。
