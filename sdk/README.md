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

指纹不一致会 403（`E_SDK_FINGERPRINT_MISMATCH`），发布新版本后页面需刷新。
