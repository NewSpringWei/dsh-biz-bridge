# 便携部署包构建器（tools/bundle）

把固定版本的 **Node + DSH + pnpm + nginx + 本插件 + 能力资源包** 组装成一个自带运行时的纯部署目录：
目标机器解压即可跑，**无需**预装 Node / DSH / pnpm / nginx。

## 前置条件

- Node 18+（脚本只用 Node 内置模块，下限来自全局 `fetch`）。若要顺带跑插件本体或单测，
  按 DSH 要求用 `^22.19.0 || >=24.0.0`。
- 构建时能访问网络（下载 Node 官方包、从 npm registry 装 DSH、下载 nginx 官方包）；离线做法见「跨平台与离线」。

## 快速开始

在仓库根 `code/` 下执行：

```bash
pnpm install && npm install --prefix admin-ui   # 首次：根只装 tsdown，admin-ui 装 React/vite
pnpm build && npm run release                    # 出插件 tgz（release/ 下已有同版本可跳过）
# 改 tools/bundle/bundle.config.json —— 至少确认 dshVersion / pnpmVersion / nodeVersion / nginxVersion / platform
node tools/bundle/bundle.mjs                    # 组装（联网：下载 Node/nginx + 安装 DSH）

node tools/bundle/bundle.mjs --check dist/dsh-biz-bridge-0.2.0-win-x64   # 交付前自检
tar -a -cf dist/dsh-biz-bridge-0.2.0-win-x64.zip -C dist dsh-biz-bridge-0.2.0-win-x64
```

> 上面示例用 0.2.0 演示；实际目录名取 `package.json#version`（`<插件版本>-<平台>`）。
>
> 末条把 zip 写进 `dist/`（已被 gitignore）。若写在仓库根，`*.zip` 并不在忽略列表里，
> 会留下一个数百 MB 的未跟踪文件。

不联网、只看脚本会组装出什么：

```bash
node tools/bundle/bundle.mjs --skip-fetch --out .work/dry-run
```

想确保 `dist/` 里只有本次构建的东西（无旧版本、无旧 zip、`.work/` 无累积）：

```bash
node tools/bundle/bundle.mjs --clean
```

## 配置：`bundle.config.json`

| 键 | 默认 | 说明 |
|---|---|---|
| `dshVersion` | `0.2.2-rc.5` | DSH 版本 |
| `pnpmVersion` | `10.18.0` | pnpm 版本。`dsh plugin add` 是 pnpm 转发器，缺了它装不上插件 |
| `nodeVersion` | `24.14.0` | Node 版本。DSH 未声明 `engines`，无法自动推导 |
| `nginxVersion` | `1.30.8` | 随包 nginx 版本（仅 Windows 目标随包） |
| `platform` | `""` | 目标平台（`win-x64` / `linux-x64` / `linux-arm64` / `darwin-arm64`…）；留空取宿主 |
| `nodeSource` | `""` | 本地 Node 安装目录；填了就不下载 |
| `nodeDistMirror` | `https://nodejs.org/dist` | Node 官方包镜像基址 |
| `nginxSource` | `""` | 本地 nginx 目录（含 `nginx.exe`）；填了就不下载 |
| `nginxDistMirror` | `https://nginx.org/download` | nginx 官方包镜像基址 |
| `out` | `dist` | 产物目录，相对 `code/` |
| `work` | `.work` | 中间物目录（下载缓存、npm 缓存），可整删 |

## 命令行参数

每个配置键都有同名 CLI 参数（`--dsh-version`、`--pnpm-version`、`--node-version`、`--nginx-version`、
`--platform`、`--node-source`、`--node-dist-mirror`、`--nginx-source`、`--nginx-dist-mirror`、`--out`、`--work`），
**优先级高于**配置文件。另有：

| 参数 | 作用 |
|---|---|
| `--config <文件>` | 换一份配置文件 |
| `--skip-fetch` | 跳过联网步骤（不下载 Node/nginx、不装 DSH）。**产物不可交付**，只用于验证脚本 |
| `--clean` | 构建前先清空 `dist/` 与 `.work/`（去掉别的版本/平台的残留、缓存与试跑产物） |
| `--check <目录>` | 交付前自检（见下） |

## 产物

```
dsh-biz-bridge-<插件版本>-<平台>/
├─ runtime/                     主程序：DSH、桥接插件、Node 运行时
│  ├─ program/node/             自带 Node（含官方 LICENSE）
│  ├─ program/dsh/              DSH 安装树 + pnpm
│  ├─ program/packages/         插件 tgz
│  ├─ program/templates/        配置模板（cordis.patch.yml，含 0.2.x biz 段）
│  ├─ dsh-home/                 本包 DSH_HOME（首启前只有 README.txt）
│  └─ fix-sandbox-acl.cmd/.ps1  运维脚本（仅 Windows 目标）
├─ nginx/                       nginx 程序 + 站点配置（对外 12062）
│  └─ conf/{nginx.conf,server/deploy.conf}
├─ capabilities/                能力资源包（定义/提示词/SDK 源码）+ publish-capability.mjs + README.md
├─ scripts/                     五个运维脚本：first-run / init / start-dsh / start-nginx / stop-nginx
├─ readme.md                    给运维的部署手册
├─ VERSION                      插件 / DSH / pnpm / Node / nginx / 平台 / 构建时间
└─ MANIFEST.sha256              全树哈希，供现场校验
```

> 顶层只允许 `runtime/ nginx/ capabilities/ scripts/` 四块加 `readme.md` `VERSION` `MANIFEST.sha256`；
> 旧的 `program/`、`dsh-biz-bridge.cmd`、`dsh-web.cmd` 等布局已移除，`--check` 会直接拒绝。
>
> `runtime/dsh-home/` 下只有 `README.txt`；`profiles/`、`settings.yaml`、`.credentials.yaml`、`tmp/`
> 都在首启后生成。插件数据根固定在 `runtime/dsh-home/dsh-biz-bridge-home/runtime/`。

## 0.2.x：能力平台、管理台与 nginx

- **先出与 `package.json#version` 一致的插件 tgz**：`npm run release`。`--check` 会核对 `VERSION` 里的
  插件版本与 `program/packages/*.tgz` 文件名一致，不一致当场报错（手工换 tgz 却忘重打包是常见事故）。
- `program/templates/cordis.patch.yml` 带 0.2.x 的 `biz:` 段样例：管理台密码 `biz.adminPasswordHash`
  （空 = 不开放密码登录，管理面只认 `admin` scope 的 RSA client）、制品上限、authorize 超时、会话有效期。
  `--check` 会检查该段是否存在。
- `scripts/first-run.cmd` 是首次部署入口：检查包完整性（Node / DSH CLI / 插件 tgz）→ 幂等调用 `init.cmd`（已有 profile 则保留）→ 打印 GUI、桥服务与 nginx 的后续步骤；可重复运行。
- `scripts/init.cmd` 首次初始化时自动写入管理台管理员密码（默认 **bridge-admin**；设环境变量
  `DSH_BRIDGE_ADMIN_PASSWORD` 可改，重跑 init 可重设），写入 profile 的 `biz.adminPasswordHash`，
  解决干净安装下管理台报 `E_ADMIN_NOT_CONFIGURED`、只能手改 YAML 的问题。密码以 scrypt 哈希落盘。
- 管理台：`http://127.0.0.1:42731/bizbridge/admin`（本机）；经 nginx 为 `http://<部署机IP>:12062/bizbridge/admin`。
  业务侧入口统一走 nginx 的 12062。
- **随包 nginx 只针对 Windows 目标**：目标为 Windows 时下载官方 nginx，并用随包模板覆盖
  `conf/nginx.conf` 与 `conf/server/deploy.conf`（12062 入口 + SSE 关缓冲）；非 Windows 目标只告警，
  需要使用者自行提供该平台的 nginx。
- 能力对外接口：`/bizbridge/cap/<slug>/sdk.js`、`/chat`、`/upload`；页面引入 sdk.js **不需要** `?fp=`——
  指纹由桥接下发时注入，仅在桥接与 SDK 内部比对（不符返回 `x-sdk-stale: 1` 触发页面重拉）。
  能力包放 `capabilities/<slug>/`（含 `capability.json`），起桥服务后用 `capabilities/publish-capability.mjs` 发布。
- 运行期数据根在 `runtime/dsh-home/dsh-biz-bridge-home/runtime/`：`capabilities/`（SDK 制品）、
  `data/`（SQLite：任务 / 能力 / 提示词 / 审计 / 用量）、`clients/`（公钥）、`workspace/`。
- 桥接 profile 模板已挂 Office 消费链：`tool-office`（office_convert / office_render / office_recalculate）
  与 `skill-office`（office-docx / office-xlsx / office-pptx 技能）。转换引擎是随包的
  `@deepseek-ai/libreoffice-kit`（内含 LibreOffice 运行时），**不依赖系统 Python**；
  `workspace-dependencies` 才是可选项，随 `DSH_PRIMARY_RUNTIME` 开关。
- `scripts/init.cmd` / `start-dsh.cmd` 把 `TEMP`/`TMP` 指到 `%LOCALAPPDATA%\dsh-biz-bridge\tmp`，
  **不再落在包内**：包根常位于盘符或用户目录之外，TEMP 写在包内会让包根会话被 DSH 沙箱拒绝。

## 交付前自检

`runtime/dsh-home/` 既是交付内容，又是运行数据区。一旦**在原地**把服务跑起来，它就会长出 `profiles/`
`settings.yaml` `tmp/` 等——该目录**不再是干净交付物**，而且看不出区别。

```bash
node tools/bundle/bundle.mjs --check dist/dsh-biz-bridge-0.2.0-win-x64
```

检查项：顶层只允许四块内容 + 交付文件（旧布局残留直接报错）、`VERSION` 的平台与版本行齐全、
`runtime/program` 实物（Node / DSH CLI / pnpm / 含 biz 段的模板 / 插件包版本与 `VERSION` 一致）、
`runtime/dsh-home/` 只有 `README.txt`、`nginx/` 可执行文件与两份配置（12062 入口 + `/bizbridge/` 反代）、
`capabilities/` 有能力包 + 发布脚本 + 说明、`scripts/` 五个脚本且 init 含管理员密码配置逻辑；`first-run` 必须串起 init/start-dsh/start-nginx，`readme.md` 必须引导到它。
另外会解析 `templates/cordis.patch.yml`（先剥离 `!!js` 自定义标签）确认 YAML 可解析，并检查随包的
`runtime/fix-sandbox-acl.ps1/.cmd` 为纯 ASCII（PowerShell 5.1 + GBK 控制台下非 ASCII 脚本会乱码）。
通过则回显 `✓`、退出码 0；有问题则列出原因、退出码 1。**验收请在副本上做。**

## Windows 沙箱权限（盘根部署）

包放在盘根（如 `D:\dsh-biz-bridge`）时，agent 可能报 `SetNamedSecurityInfoW failed (Win32 5)`：
盘根下新建目录默认只给管理员组「完全控制」，普通身份拿不到 `WRITE_OWNER`，沙箱无法建会话工作区。

跑一次随包脚本（**不需要管理员权限**，会打印回滚命令）：

```bat
runtime\fix-sandbox-acl.cmd          :: 只检测
runtime\fix-sandbox-acl.cmd --fix    :: 应用授权；然后重启 GUI 与桥服务
```

脚本按当前布局定位 `<runtime>`、`<runtime>\workspace`、`<runtime>\dsh-home\dsh-biz-bridge-home\runtime\workspace`
及其已存在的每个 client 子目录（`-Root` 可显式指定包根或 runtime 目录）。

## 跨平台与离线

| 场景 | 做法 |
|---|---|
| 同平台构建 | 默认（`platform` 留空 = 宿主） |
| 交叉构建 | `--platform linux-x64` 等，脚本会下对应平台的 Node 官方包；Windows 以外的目标暂不随包 nginx |
| 受限网络 | `--node-dist-mirror` / `--nginx-dist-mirror`；npm 侧可配 registry |
| 完全离线 | `--node-source <本地 Node 目录> --nginx-source <本地 nginx 目录>`；DSH 树仍需 npm（可预热 `.work/npm-cache`） |

Linux / macOS 解压需要系统 `tar`。`--node-source` / `--nginx-source` 必须指到**含可执行文件**的目录
（Node：`node.exe` 或 `bin/node`；nginx：`nginx.exe`）。

## 许可与再分发

产物再分发了 Node 运行时、nginx 与整棵 DSH 依赖树：

- 官方 Node 包自带 `LICENSE`，下载路径会带入；缺失时脚本会**告警**。
- 用 `--node-source` 复制宿主 Node 目录时，该目录可能没有 LICENSE，对外分发前请补齐。
- nginx 的 LICENSE 位于 `nginx/` 目录内；`node_modules` 内各包的 LICENSE 随包保留，裁剪产物时不要删。

## 常见问题

| 现象 | 处理 |
|---|---|
| `插件包不存在` | 先 `pnpm install && pnpm build && npm run release` |
| 下载或安装失败 | 换 `--node-dist-mirror` / `--nginx-dist-mirror` / 配 registry；完全离线用 `--node-source` + `--nginx-source` |
| 校验和不匹配 | 下载中断或镜像不同步；脚本已删除坏包，重跑即可 |
| `npm install 失败` | 检查 registry 可达性；可预热 `.work/npm-cache` 后重试 |
| `--check` 报 `dsh-home/ 已被运行污染` | 该目录已被当数据目录用过；重新构建 |
| `--check` 报插件包版本与 `VERSION` 不一致 | 先 `npm run release` 出同版本 tgz 再重新打包，不要手工替换 tgz |
| `--check` 报「不应存在 dsh-biz-bridge.cmd」 | 旧布局残留；用新版构建器重新组装 |
| 管理台打不开 / `E_ADMIN_NOT_CONFIGURED` | 先跑 `scripts/init.cmd`（默认密码 bridge-admin），再启动桥服务；改密码用 `DSH_BRIDGE_ADMIN_PASSWORD` 重跑 init |
| nginx 起不来（12062 被占） | 改 `nginx/conf/server/deploy.conf` 的 `listen`，或先停占用 12062 的进程 |
