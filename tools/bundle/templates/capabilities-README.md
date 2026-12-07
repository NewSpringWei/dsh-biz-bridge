# 能力资源包（capabilities/）

本目录是**能力资源包**：能力定义、提示词、浏览器 SDK 源码与发布脚本。
服务部署并启动后，在本包根目录执行发布命令，把能力注册进桥接服务。

## 目录

    capabilities/
    ├─ <slug>/              能力包（capability.json、prompt/、sdk/）
    ├─ publish-capability.mjs  发布脚本（Node 内置模块，无外部依赖）
    └─ README.md            本文件

## 发布（服务已启动、管理台密码已配置）

在部署包根目录执行：

    runtime\program\node\node.exe capabilities\publish-capability.mjs --slug <slug> --bridge http://127.0.0.1:42731 --password <管理台密码>

- 版本口径：能力 / 制品 / 提示词三版本取自能力包 `capability.json` 的 `versions`，
  也可用 `--capability-version`、`--artifact-version`、`--prompt-version` 覆盖。
- 常用开关：`--no-activate`（只发布不激活）、`--dry-run`（只打印步骤）、
  `--skip-build`（直接用 sdk/dist/sdk.js）、`--note <说明>`。
- 管理台密码在 `runtime\dsh-home\profiles\bizbridge\cordis.patch.yml` 的
  `biz.adminPasswordHash`（未配置时密码登录关闭，需用 admin scope 的 RSA client）。

## 验证

- 管理台「能力」页出现该能力，提示词模板出现对应版本（已发布 / 生效中）；
- `GET /bizbridge/cap/<slug>/sdk.js` 返回 200，响应体已注入本次制品指纹（`Cache-Control: no-store`）。

## 常见问题

| 现象 | 处理 |
|---|---|
| 发布脚本 401/500 | 管理台密码未配置或不对：配置 `biz.adminPasswordHash` 后重启桥服务 |
| 找不到能力包元数据 | 在部署包根目录执行，且 `capabilities/<slug>/capability.json` 存在 |
| 版本冲突/已是发布态 | 换新版本号（`--version`），或在管理台另存草稿后发布 |
| SDK 404 | 能力已注册但制品未激活：管理台能力详情里把对应制品版本「设为生效」 |
