# SDK 目录

浏览器端制品（`sdk.js`）的源码。**每个能力一份，互不共享。**

## 结构

```
sdk/
├── capabilities/
│   └── <slug>/
│       ├── vendor/bizbridge-sdk/   # 内核副本（自举 / 请求 / 流式 / UI / 错误）
│       ├── src/sdk.js              # 该能力的入口：全局名、文案、业务默认值
│       ├── build.mjs               # 打成 IIFE 单文件
│       ├── dist/sdk.js             # 产物，上传到桥接系统的「能力 → 制品」
│       └── README.md
└── README.md
```

## 分支队列（一次一条）

主干是「点按钮 -> 流式出字」，之后按这条队列逐步加。**已落地**：主干 v0（`1.0.x`）、**B1 回填钩子**（`0.2.0`，`getContext` / `applyResult`）。

| 编号 | 内容 | 状态 |
|---|---|---|
| B1 | 回填钩子：`getContext` 取上下文、`applyResult` 回填、返回 false 阻断、异常隔离 | 已落地（form-mate v0.2.0，真机 9/9） |
| B2 | 面板：消息流、输入框、停止 | 待做 |
| B3 | 中止 + 超时 + 重试 | 待做 |
| B4 | 错误细分与文案 | 待做 |
| B5 | 主题 / 进度 / 无障碍 | 待做 |
| B6 | SPA 重扫 + 多实例 | 待做 |
| B7 | `.d.ts` + 制品模板 + 示例页 | 待做 |
| B8 | debug 与脱敏 | 待做 |

## 三条原则

1. **SDK 可有可无**。能力可以只提供 RSA 接口（服务端调 `/api/v1/callback`），不需要浏览器端代码。
2. **一旦有，就独享**。一个 SDK 只服务一个能力，产物一对一。
3. **可以拿走一份，不能完全复用**。允许把内核源码复制到 `vendor/` 后各自演化；禁止多个能力 `import` 同一份产物或同一份源码。

## 为什么复制而不是共享

共享内核意味着改动会同时打到所有能力：A 能力升级了流式解析，B 能力的产物行为跟着变，回归成本落在谁身上都不公平。复制的代价是重复——但重复是**显式**的，升级哪个能力由人决定。

## 隔离点

即使同一个页面上挂了两个能力的 SDK，也必须互不影响：

| 共享点 | 做法 |
|---|---|
| 全局命名空间 | 每个能力用独立名（如 `window.__bb_formMate`），不共用 `window.BizBridge` |
| Shadow DOM | 每个实例自建 host，`data-bizbridge` 带 slug |
| 存储键 | 若用到位置记忆等状态，键名带 slug |
| 请求 | 各自打到自己的 `/bizbridge/cap/<client>/<slug>/chat` |

## 产物怎么上线

1. `node sdk/capabilities/<slug>/build.mjs`
2. 管理台「配置 → 能力」选中该能力 →「制品 / 模板」→ 上传 `dist/sdk.js`，版本如 `1.0.0`
3. 发布该版本 → 页面引用 `/bizbridge/cap/<client>/<slug>/sdk.js?fp=sha256:<发布后的 sha256>`

## 回填能力（B1）

内核接受 `hooks: { getContext?, applyResult? }`，业务侧通过全局 `window.__bbFormMateHooks` 或 `setHooks()` 注册：

- `getContext()` 在组包前调用，返回值作为 `payload`（显式 `send({ payload })` 时以显式值为准）；抛错则**不发请求**，报 `E_HOOK_FAILED`
- `applyResult(text, { taskId })` 在 `done` 前调用，返回值决定面板提示：`false` -> 「未应用到页面」、字符串或 `{note}` -> 该文案、其它 -> 「已应用到页面」；抛错只提示失败，**本次仍算成功**
- 面板下方灰条显示这条 note；`done` 事件载荷带 `applied`（`{ ok, note }`）

契约细节见 `capabilities/form-mate/README.md` 的「回填：两个钩子」一节。

指纹不一致会 403（`E_SDK_FINGERPRINT_MISMATCH`），发布新版本后页面需刷新。
