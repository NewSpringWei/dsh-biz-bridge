# 能力平台 Demo · 业务系统接入样例

这是开源能力源（`code/capabilities/`）附带的演示站，演示**业务系统侧**如何接入能力平台：
一个普通 HTML 页面 + 一个零依赖 Node 后端，挂上能力 SDK 就能对话、上传附件、回填表单。
它不是 API 参考，也不随插件 tgz 分发；生产接入请看能力包 README 与插件文档。

演示数据全部虚构（设备、人员、编号都是示例），服务只监听 `127.0.0.1`。

## 端口

| 端口 | 角色 |
| --- | --- |
| 42730 | DSH GUI（web profile，插件面板在这里） |
| 42731 | 桥接系统（能力 SDK / chat / upload / 管理台） |
| 42732 | demo 业务后端（本目录，页面 + authorize + 反代） |
| 42733 | nginx 参考配置（可选，仅演示真实网关形态） |

## 启动

前置：桥接已在 `http://127.0.0.1:42731` 运行（在 DSH GUI 的插件面板里启动）。

1. 首次准备（登记 demo-client、分配能力；可重复执行）：

   ```bash
   node code/capabilities/demo/seed.mjs
   ```

   若提示找不到能力，先发布能力包：

   ```bash
   node code/scripts/publish-capability.mjs --slug form-mate
   ```

2. 启动 demo 后端：

   ```bash
   node code/capabilities/demo/server/server.mjs
   ```

3. 浏览器打开 <http://127.0.0.1:42732/>，进入「填表助手」场景。

4. （可选）经 nginx 复现真实部署形态：

   ```bash
   nginx -p code/capabilities/demo/nginx/ -c nginx.conf
   ```

   然后打开 <http://127.0.0.1:42733/>。

## 演示什么

- **能力画廊**：demo 首页按能力包自动生成卡片，新增能力包不用改演示站代码。
- **设备报修申请单**：19 个字段（含下拉、单选、时间、附件），预填一部分，让填表助手补全空字段。
- **附件直传**：在对话窗口上传照片/说明文件，附件走桥接直传端点（`/bizbridge/cap/<client>/<slug>/upload`），不经过 demo 后端。
- **authorize fail-closed**：把右侧策略切到「拒绝」，下一次对话桥接直接失败，可观察阻断式确认的语义。
- **SSE 流式**：三段回复（思考 / 回复 / 数据）逐段渲染，回填后页面上弹出「已回填 N 个字段」。

## 怎么加一个场景

1. 在能力包里声明场景（`code/capabilities/<能力>/capability.json`）：

   ```json
   { "demo": { "scenario": "my-form" } }
   ```

2. 在本目录 `scenarios/my-form/` 下放三份数据：

   - `fields.json`：表单结构（`formId` / `title` / `sections[].fields[]`，字段支持 text、tel、number、date、datetime-local、select、radio、textarea、file）
   - `seed.json`：预填值（键为字段 `name`）
   - `hooks.js`：页面钩子（`__bbFormMateHooks` 的 `getBizId` / `getContext` / `applyResult`）

3. 刷新首页，卡片会自动出现。

## 文件结构

```text
capabilities/demo/
├── server/server.mjs      零依赖业务后端（页面渲染 + authorize + /bizbridge 反代）
├── web/                   页面模板与样式（index.html / scenario.html / demo.css / index.js）
├── scenarios/form-mate/   设备报修场景（fields / seed / hooks）
├── nginx/nginx.conf       nginx 参考配置（可选，42733）
├── seed.mjs               登记 demo-client + 分配能力
└── README.md
```

## 相关文档

- 能力源与发布：`code/capabilities/README.md`
- 填表助手能力包：`code/capabilities/form-mate/README.md`
- 部署架构与调用时序：`code/docs/architecture/`
- 业务系统接入说明（私有 POC 文档）：`plugins/dsh-biz-bridge/poc/接入说明.md`
