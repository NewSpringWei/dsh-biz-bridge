/**
 * SDK 构建版本（能力制品版本号），由 build.mjs 通过 esbuild define 注入。
 *
 * 只用于桥接侧日志与版本偏差告警，不参与鉴权，也不出现在页面可见的配置里。
 */

/* global __BFF_SDK_VERSION__ */
export const SDK_VERSION = typeof __BFF_SDK_VERSION__ === 'string' ? __BFF_SDK_VERSION__ : 'dev'
