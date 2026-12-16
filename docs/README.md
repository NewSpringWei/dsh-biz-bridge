# 文档索引

本目录是 dsh-biz-bridge 的开源文档，按主题组织：

| 文档 | 内容 |
| --- | --- |
| [api.md](api.md) | HTTP API 参考（平台 API / 能力接入 / 管理面） |
| [config.md](config.md) | 配置文件字段、数据根、部署形态与端口约定 |
| [building.md](building.md) | 构建、打包与发布流程 |
| [security.md](security.md) | 安全模型（指纹、authorize、grant、回调校验） |
| [plugin.zh.md](plugin.zh.md) | 插件详情（插件页展示的中文说明；同目录 `plugin.en.md` 为英文版） |
| [../capabilities/README.md](../capabilities/README.md) | 能力平台：能力包结构、SDK 三层结构、发布脚本与分支队列 |
| [../tools/bundle/README.md](../tools/bundle/README.md) | 便携部署包：自带 Node / DSH / pnpm / nginx 的纯部署目录构建与自检 |
| [../tools/context-test-server/README.md](../tools/context-test-server/README.md) | 上下文测试服务（test-only MCP Server）：业务系统接入联调、场景矩阵、HTTP 异常端点与日志说明 |
| [cordis.patch.yml](cordis.patch.yml) | 插件配置模板（profile 层补丁） |
| [architecture/capability-architecture.svg](architecture/capability-architecture.svg) | 能力平台架构总览：部署形态 / 进程模型 / 能力链路 / 数据落点 |
| [architecture/capability-sequence.svg](architecture/capability-sequence.svg) | 一次能力对话与附件直传时序：直传链路与对话链路 |
| [architecture/rsa-architecture.svg](architecture/rsa-architecture.svg) | RSA 平台 API 架构总览：业务系统侧 / 验签与路由 / 任务面 / 回调送达与附件 / 数据落点 |
| [architecture/rsa-sequence.svg](architecture/rsa-sequence.svg) | RSA 平台 API 时序：同步流式响应与异步回调响应两条链路 |

## 架构图

四张图分两组，每组一张静态架构总览 + 一张动态时序，配套使用。文件名前缀区分两套平台：`capability-*` 是能力平台（填表助手等能力接入），`rsa-*` 是既有 RSA 平台 API（业务系统后端签名调用）。

### 能力平台（capability-*）

- `capability-architecture.svg`：静态架构总览，按 ① 分发与安装 → ② 业务系统侧 → ③ 桥接独立进程 → ④ DSH GUI 进程 → ⑤ 开源能力源 五个分区展开，回答「部署形态、进程模型、数据落点」。
- `capability-sequence.svg`：动态时序，横向 7 个参与者（浏览器页面 / nginx / 桥接 cap / 业务后端 / DSH core / 模型 API / 数据落点），纵向两条链路：① 页面加载与附件直传（SDK 直传桥接，业务后端不参与）② 一次能力对话（BFF → authorize → DSH agent → SSE 三段回复 → 回填）。

### RSA 平台 API（既有，rsa-*）

- `rsa-architecture.svg`：静态架构总览，按 ① 业务系统侧 → ② RSA 入口与路由 → ③ 任务面（队列 / 调度器 / 执行器）→ ④ 回调送达与附件转接 → ⑤ 数据落点与配置 五个分区展开；右侧标注回调链路（桥接 POST callback_url 到业务回调接收端）。
- `rsa-sequence.svg`：动态时序，横向 6 个参与者（业务系统后端 / 桥接入口 / 任务面 / DSH core / 模型 API / 业务回调接收端），纵向两条链路：① 同步流式（POST /api/v1/stream，SSE 直出，逐帧回推）② 异步回调（POST /api/v1/callback 入队 → 调度器执行 → POST 回调结果 → 失败重试 / redeliver / replay）。

查看与维护：

- 单文件矢量图，无外部依赖，深色模式自适应；浏览器直接打开（可缩放、文字可选中），GitHub 上点击即渲染，README 中可用 `![](docs/architecture/rsa-architecture.svg)` 嵌入。
- 编辑：颜色变量在文件头 `<style>` 的 `--s1`～`--s4` / `--box-*`；`capability-architecture` 按五个分区带排布，`capability-sequence` 参与者列距 170px、消息行距 30px，`rsa-sequence` 列距 190px、消息行距 28px；改后分别用浅色/深色浏览器模式自检（无重叠、无色差）。

> 版本口径：图描述结构与链路，不绑定具体插件版本；端口 42730（GUI）/ 42731（bridge）/ 42732（demo）/ 42733（nginx）。实现变更引起结构变化时同步维护图。
