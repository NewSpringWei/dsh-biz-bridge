# 文档索引

本目录是 dsh-biz-bridge 的开源文档，按主题组织：

| 文档 | 内容 |
| --- | --- |
| [api.md](api.md) | HTTP API 参考（平台 API / 能力接入 / 管理面） |
| [config.md](config.md) | 配置文件字段、数据根、部署形态与端口约定 |
| [building.md](building.md) | 构建、打包与发布流程 |
| [security.md](security.md) | 安全模型（指纹、authorize、grant、回调校验） |
| [cordis.patch.yml](cordis.patch.yml) | 插件配置模板（profile 层补丁） |
| [architecture/architecture.svg](architecture/architecture.svg) | 0.2.0 架构总览：部署形态 / 进程模型 / 能力链路 / 数据落点 |
| [architecture/sequence.svg](architecture/sequence.svg) | 一次能力对话与附件直传时序：直传链路与对话链路 |

## 架构图

两张图配套使用，互为补充：

- `architecture/architecture.svg`：静态架构总览，按 ① 分发与安装 → ② 业务系统侧 → ③ 桥接独立进程 → ④ DSH GUI 进程 → ⑤ 开源能力源 五个分区展开，回答「部署形态、进程模型、数据落点」。
- `architecture/sequence.svg`：动态时序，横向 7 个参与者（浏览器页面 / nginx / 桥接 cap / 业务后端 / DSH core / 模型 API / 数据落点），纵向两条链路：① 页面加载与附件直传（SDK 直传桥接，业务后端不参与）② 一次能力对话（BFF → authorize → DSH agent → SSE 三段回复 → 回填）。

查看与维护：

- 单文件矢量图，无外部依赖，深色模式自适应；浏览器直接打开（可缩放、文字可选中），GitHub 上点击即渲染，README 中可用 `![](docs/architecture/architecture.svg)` 嵌入。
- 编辑：颜色变量在文件头 `<style>` 的 `--s1`～`--s4` / `--box-*` / `--c-*`；architecture.svg 按五个分区带排布，sequence.svg 的参与者列距 170px、消息行距 30px；改后分别用浅色/深色浏览器模式自检（无重叠、无色差）。

> 版本口径：图对应插件 0.2.0；端口 42730（GUI）/ 42731（bridge）/ 42732（demo）/ 42733（nginx）。demo 与 capabilities/ 迁移为目标形态，落地后图不随代码变化。
