# 业务桥接服务（dsh-biz-bridge）

把 DeepSeek Harness（DSH）的 agent 能力以标准 HTTP 协议开放给业务系统：业务方发一个带签名的请求，即可获得**流式（SSE）**或**回调**两种响应；`session_id` 复用即多轮上下文，任务调度与日志全部落 SQLite。插件同时提供**附件双向转接**（业务方用 URI 提交图片/文件，agent 产物登记后以签名下载接口回传）与**能力平台**（注册能力、发布浏览器 SDK 制品与提示词模板、管理台）。

## 一个包，两种角色

| 角色 | 入口 | 装在哪 | 做什么 |
| --- | --- | --- | --- |
| GUI 面板 | `.`（`lib/panel.mjs`） | GUI 所在 profile（desktop / web） | 查看服务状态、启停、看日志；以 detached 方式启动/停止独立服务进程，并读写本 home 的 `service_config` / `service_instance_log` 登记表 |
| 服务本体 | `./runtime`（`lib/index.mjs`） | 独立的 `bizbridge` profile | 对外提供 HTTP/SSE/回调、能力平台与管理台 |

服务进程由面板以 detached 方式启动，**GUI 退出不影响它继续运行**。面板只监控与控制：只读写服务登记表（`service_config` / `service_instance_log`，与桥接共用同一个 SQLite 文件），不读写其余业务表。

## 安装与启动

```bash
# 1. 独立 profile 安装服务本体（引导时自动带上 @deepseek-ai/dsh-base）
dsh plugin --profile bizbridge add ./release/dsh-biz-bridge-0.2.0.tgz

# 2. 启动服务
dsh --profile bizbridge
```

启动日志出现 `activation rescue` 与 `activated` 即成功。GUI 侧把同一个 tgz 装进 GUI 所在 profile 即可获得面板。

## 面板与管理台

- **面板**：GUI 插件页的「业务桥接服务」，可挂在左侧边栏 / 设置·导航栏 / 设置·内置插件三处；四张卡片（入口显示卡带三个显示开关、状态卡可编辑服务端口）+ 服务启停 + 日志查看。
- **管理台**：`http://127.0.0.1:42731/bizbridge/admin`（密码取自 profile 配置的 `biz.adminPasswordHash`；哈希为空即不开放密码登录，`bridge-admin` 只是初始化脚本写入的初始口令），管理能力、SDK 制品、提示词模板、客户端分配、用量与审计。

## 数据根

`<DSH_HOME>/dsh-biz-bridge-home/runtime` —— 跟随 `DSH_HOME`，与进程 cwd 无关；换 home 或整目录搬移后，实例流水与制品仍能对上。桥接是独立进程，同 home 单实例。

## 安全边界

面向**可信业务系统**：平台 API（`/bizbridge/api/v1/*`）要求持私钥签名认证，能力平台 `/bizbridge/cap/<client>/<slug>/*` 不做 RSA 验签（client 段由请求方自报，授权靠 client 状态、客户端分配与制品指纹）；业务方转发过来的内容可能源自更上游，内容层仍按不可信处理。入口校验（签名、SSRF、路径越界、越权、附件体量与完整性）与 agent 工具约束由插件负责，读边界与容器隔离由 DSH 运行时承担。未配任何 client 时服务照常启动，但平台 API 返回 401（fail-closed）。

## 文档

- [构建、测试与发布](building.md)
- [配置与部署](config.md)
- [HTTP 接入：签名协议、接口定义、错误码](api.md)
- [安全模型](security.md)
- 版本历史：[release/CHANGELOG.md](https://github.com/NewSpringWei/dsh-biz-bridge/blob/main/release/CHANGELOG.md)
