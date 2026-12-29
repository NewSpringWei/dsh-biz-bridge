/**
 * 接入说明的数据源（P5.x R8）。
 *
 * 管理台「工具 → 接入说明」从这里渲染，而不是手写死 HTML：
 * 分组固定为「平台 API / 能力接入 / 管理面」三类，路径与常量在此集中维护，
 * 前端只负责展示，避免页面与后端路由各自漂移。
 */

export interface ApiDocRoute {
  method: string
  path: string
  auth: string
  note: string
}

export interface ApiDocSample {
  title: string
  body: string
}

export interface ApiDocGroup {
  key: string
  title: string
  summary: string
  routes: ApiDocRoute[]
  samples?: ApiDocSample[]
  notes?: string[]
}

const API_PREFIX = '/bizbridge/api/v1'
const CAP_PREFIX = '/bizbridge/cap'
const ADMIN_PREFIX = `${API_PREFIX}/admin`

/** 三类接入说明：固定业务 API / 能力接入 / 管理面。 */
export function describeApiSurface(): ApiDocGroup[] {
  return [
    {
      key: 'platform',
      title: '平台 API（固定）',
      summary: '业务系统按客户端私钥签名调用，scope 决定可用的能力组。',
      routes: [
        { method: 'POST', path: `${API_PREFIX}/stream`, auth: 'RSA · stream', note: '流式响应（SSE），事件 start/chunk/reasoning/done/error' },
        { method: 'POST', path: `${API_PREFIX}/callback`, auth: 'RSA · callback', note: '回调响应入队，立即返回 task_id' },
        { method: 'POST', path: `${API_PREFIX}/tasks/list`, auth: 'RSA', note: '任务列表（限本客户端），可按状态/类型/时间筛选' },
        { method: 'POST', path: `${API_PREFIX}/tasks/{id}`, auth: 'RSA', note: '任务详情（含入参、结果、附件）' },
        { method: 'POST', path: `${API_PREFIX}/tasks/{id}/logs`, auth: 'RSA', note: '任务日志分页' },
        { method: 'POST', path: `${API_PREFIX}/tasks/{id}/cancel`, auth: 'RSA', note: '取消任务（运行中会同时中断 agent）' },
        { method: 'POST', path: `${API_PREFIX}/tasks/{id}/replay`, auth: 'RSA · callback', note: '重放回调任务' },
        { method: 'POST', path: `${API_PREFIX}/tasks/{id}/redeliver`, auth: 'RSA · callback', note: '重新投递回调（不重跑模型）' },
        { method: 'POST', path: `${API_PREFIX}/tasks/{id}/priority`, auth: 'RSA', note: '调整排队优先级（仅 queued）' },
        { method: 'GET', path: `${API_PREFIX}/attachments/{attachment_id}`, auth: 'RSA · 附件属主或 admin', note: '按附件 id 下载字节流（签名方法为 GET，请求体按空串摘要）' },
        { method: 'POST', path: `${API_PREFIX}/attachments/download`, auth: 'RSA', note: '按附件 id 下载字节流（POST 签名，与业务调用方式一致）' },
        { method: 'POST', path: `${API_PREFIX}/stats`, auth: 'RSA', note: '运行统计（任务量/成功率/队列/回调）' },
        { method: 'POST', path: `${API_PREFIX}/models`, auth: 'RSA', note: '可用模型目录（provider 级失败如实上报）' },
        { method: 'POST', path: `${API_PREFIX}/speech/transcribe`, auth: 'RSA · stream', note: '语音转文字：base64 的 16 kHz 单声道 PCM16 WAV → text；不建任务、不写会话、不落盘音频；需宿主启用 DSH「语音输入」插件' },
        { method: 'POST', path: `${API_PREFIX}/sessions/{id}/messages`, auth: 'RSA · admin', note: '会话消息投影' },
        { method: 'POST', path: `${API_PREFIX}/callback-test/{id}`, auth: 'RSA', note: '回调追踪：测试接收器里该任务的投递记录（仅任务所属 client 或 admin）' },
        { method: 'POST', path: `${API_PREFIX}/sync`, auth: '同源免签', note: '模型配置同步（第一方工具入口，不接受参数）' },
      ],
      notes: [
        '签名头：X-Client-Id / X-Timestamp / X-Nonce / X-Signature',
        '签名串：METHOD + pathname + timestamp + nonce + SHA256(body)，RSA-SHA256 后 Base64；pathname 为完整路径（含 /bizbridge 前缀）、不含 query，SHA256 为小写十六进制',
        'biz_id 是业务幂等键：同一 client_id + biz_id 的重复提交按 409 DUPLICATE_BIZ_ID 拒绝（不自动继号）；要重跑旧任务请用 replay（新任务 replay_seq = 当前最大值 + 1）。因此每次新任务（含多轮对话的每一轮）都必须使用新的 biz_id',
        '错误体统一为 {"error":{"code","message","details"}}，code 见各接口说明',
        '实现参考：/bizbridge/static/client.html（纯前端单文件，签名构造与流式/回调的完整 JS 实现）',
      ],
    },
    {
      key: 'capability',
      title: '能力接入',
      summary: '业务前端通过同域反代加载某个客户端能力，浏览器直连，不再内置任何私钥。',
      routes: [
        { method: 'GET', path: `${CAP_PREFIX}/{client}/{capability}/sdk.js`, auth: '免签', note: '下发当前已发布制品（application/javascript），桥接在下发时把制品指纹注入 SDK 内部，页面不需要也知道指纹；旧页面仍带 ?fp= 且与当前制品不符时返回 200 + x-sdk-stale:1 与自愈脚本（SDK 自动刷新页面重取）' },
        { method: 'POST', path: `${CAP_PREFIX}/{client}/{capability}/chat`, auth: '指纹 + 业务确认', note: 'BFF 入口：校验指纹 → 调业务系统 authorize → 渲染模板 → 直调流式链路；仅 authorize 模式能力可用，rsa 模式能力返回 403 E_AUTH_MODE_MISMATCH' },
        { method: 'POST', path: `${CAP_PREFIX}/{client}/{capability}/upload?name=...`, auth: '指纹', note: '浏览器直传附件（bridge 模式）：校验 client / 能力 / 授权 / 指纹后暂存在桥接进程内，返回 {ok,id,name,mime,bytes,sha256}；受 attachments.enabled 开关控制，单文件 ≤ attachments.maxFileBytes（默认 32 MiB），暂存 30 分钟、进程重启失效；chat 的 attachments 用 {id,name,mime}（直传）或 {uri,name,mime}（业务侧上传回拉）引用，type 由服务端按 mime 判定' },
        { method: 'POST', path: `${CAP_PREFIX}/{client}/{capability}/speech`, auth: '指纹 + 业务确认', note: '能力页面内语音转文字（平台基础服务，不是独立能力）：请求 bff/req/1 外层 + audio（标准 base64 的 16 kHz 单声道 PCM16 WAV）；校验能力/分配/指纹/authorize 后调用 DSH 语音服务，返回 {text,audioSeconds,inferenceSeconds,provider}；不建任务、不写会话、不落盘音频；服务未启用返回 503 E_SPEECH_UNAVAILABLE' },
      ],
      samples: [
        {
          title: 'BFF 请求外层（bff/req/1）',
          body: JSON.stringify(
            {
              version: 'bff/req/1',
              sessionId: '业务侧会话 id',
              bizId: '业务单据 id',
              text: '用户输入（可选，非空且 ≤20000 字符）',
              payload: { 任意业务数据: '进入提示词模板渲染上下文（{{payload}}），不转发给能力制品或业务系统' },
              attachments: [{ id: 'bridge-upload 临时 id', name: '文件名', mime: 'image/png' }],
              options: { provider: '可选', model: '可选', reasoningEffort: '可选', maxTokens: '可选' },
              clientId: '可选，替代路径中的 client 段',
            },
            null,
            2,
          ),
        },
        {
          title: '业务系统 authorize 回调（桥接系统 → 你的 authorize_url）',
          body: JSON.stringify(
            {
              clientId: 'acme',
              capability: { slug: 'demo', name: '能力名称' },
              sessionId: '业务侧会话 id',
              bizId: '业务单据 id',
              credentials: { 浏览器带来的凭证: '原样透传' },
            },
            null,
            2,
          ),
        },
        { title: 'authorize 放行响应', body: JSON.stringify({ ok: true }, null, 2) },
      ],
      notes: [
        '指纹规则（桥接内部机制）：SDK 由桥接下发时注入当前制品 sha256，chat/upload 由 SDK 内部携带并与生效制品比对；不符返回 403 E_SDK_FINGERPRINT_MISMATCH（在触达业务后端之前）。业务页面与业务后端都不需要设置或校验指纹；旧页面带 ?fp= 仍然兼容，与当前制品不符时 sdk.js 返回 200 + x-sdk-stale: 1 + 自愈脚本',
        'authorize 请求为 POST application/json；默认 5 秒超时（biz.authorizeTimeoutMs 可调），网络错误 / 非 2xx / 非法 JSON / ok!==true / 未配置 authorize_url 一律 fail closed（403）',
        'authorize 回调不下发业务数据（payload）：只带定位信息，业务系统可凭 bizId / sessionId 自行取用',
        '会话复用：同一 sessionId 复用同一条 agent 会话；DSH 内部会话名为 <clientId>:stream:cap-<slug>-<归一化 sessionId>（BFF 下发的 session_id 为 cap-<slug>-<归一化 sessionId>），bizId 只作幂等/追溯，不参与命名，不会与业务 stream 串台',
        'payload 与 text 的区别：payload 仅进入提示词模板渲染上下文（{{payload}} / {{payload.xxx}}，模板未引用则不生效）；text 作为「用户输入」单独追加在 skill 提示词之后；两者都不转发给能力制品或业务系统',
        'BFF 外层可选字段：text（非空且 ≤20000 字符）、attachments（≤20 条）、clientId（替代路径 client 段或 x-client-id 头）；options 白名单为 provider / model / reasoningEffort / maxTokens，管理台在 client 上锁定的模型字段优先，覆盖浏览器传入值',
        '前端接入：<script src="/bizbridge/cap/acme/demo/sdk.js"></script>，同域反代，不开放跨域；页面不需要 ?fp=，指纹由桥接下发时注入 SDK',
      ],
    },
    {
      key: 'admin',
      title: '管理面',
      summary: '仅本机/内网可达，cookie 会话认证；用于注册客户端与能力、上传制品、发布模板。',
      routes: [
        { method: 'POST', path: `${ADMIN_PREFIX}/session`, auth: '密码', note: '管理员登录，写入 HttpOnly cookie（DELETE 登出）' },
        { method: 'POST', path: `${ADMIN_PREFIX}/clients`, auth: 'cookie', note: 'list / create / update / setStatus（publicKey 支持粘贴 PEM）' },
        { method: 'POST', path: `${ADMIN_PREFIX}/capabilities`, auth: 'cookie', note: 'list / create / get / update / publish / activate / versions / disable / delete' },
        { method: 'POST', path: `${ADMIN_PREFIX}/capabilities/grants`, auth: 'cookie', note: 'list / grant / revoke：把某个能力授权给指定 client（未授权的能力 chat/upload 直接 403）' },
        { method: 'POST', path: `${ADMIN_PREFIX}/capabilities/context-source`, auth: 'cookie', note: 'get / set / clear：维护某能力开放关系上的上下文来源（MCP Server 地址、工具名、启用、失败策略）；snapshots 只读查询快照摘要（不含原文）' },
        { method: 'POST', path: `${ADMIN_PREFIX}/capabilities/artifact`, auth: 'cookie', note: '上传制品（原始字节 + x-file-name，服务端算 sha256）' },
        { method: 'POST', path: `${ADMIN_PREFIX}/capabilities/artifact/publish`, auth: 'cookie', note: 'publish / activate / rollback（切换 current_version）' },
        { method: 'POST', path: `${ADMIN_PREFIX}/capabilities/artifact/list`, auth: 'cookie', note: '某能力的制品版本列表' },
        { method: 'POST', path: `${ADMIN_PREFIX}/capabilities/prompt`, auth: 'cookie', note: 'list / save / update / publish / activate / resolve（提示词模板按通用 Skill 协议：SKILL.md + userTemplate；三态：草稿可编辑、已发布冻结、生效指针只能指向已发布）；remote-list / remote-detail / remote-import（技能仓库只读代理；导入只生成内部草稿并记录来源）；remote-config-get / remote-config-set / remote-config-reset（管理台覆盖技能仓库地址与超时，落 biz_setting；优先级高于 profile）' },
        { method: 'POST', path: `${ADMIN_PREFIX}/audit`, auth: 'cookie', note: 'tail（最近 N 条）/ page（服务端分页 + action/result 过滤；只追加，detail 已脱敏）' },
        { method: 'POST', path: `${ADMIN_PREFIX}/quota`, auth: 'cookie', note: 'summary（按客户端+本地日聚合，可传 from/to 与 tzOffsetMinutes）/ requests（某日请求明细分页 page/pageSize）/ snapshot / list 用量' },
        { method: 'POST', path: `${ADMIN_PREFIX}/tasks`, auth: 'cookie', note: '运行区：list / detail / logs / cancel / replay / redeliver / priority' },
        { method: 'POST', path: `${ADMIN_PREFIX}/stats`, auth: 'cookie', note: '运行统计' },
        { method: 'POST', path: `${ADMIN_PREFIX}/session-msgs`, auth: 'cookie', note: '按 task_id（推荐）或内部 session_id 查会话消息' },
        { method: 'POST', path: `${ADMIN_PREFIX}/docs`, auth: 'cookie', note: '返回本接入说明的数据（groups）' },
        { method: 'GET', path: `${ADMIN_PREFIX}/capabilities/artifact/download?id=...`, auth: 'cookie', note: '下载指定制品版本（application/javascript）' },
        { method: 'POST', path: `${ADMIN_PREFIX}/integration/stream`, auth: 'cookie', note: '接入测试：进程内代调用流式链路（SSE）' },
        { method: 'POST', path: `${ADMIN_PREFIX}/integration/callback`, auth: 'cookie', note: '接入测试：代调用回调入队' },
        { method: 'POST', path: `${ADMIN_PREFIX}/integration/callback-trace`, auth: 'cookie', note: '接入测试：回调追踪' },
        { method: 'POST', path: `${ADMIN_PREFIX}/integration/models`, auth: 'cookie', note: '接入测试：模型目录' },
        { method: 'POST', path: `${ADMIN_PREFIX}/integration/sync`, auth: 'cookie', note: '接入测试：模型配置同步' },
        { method: 'POST', path: `${ADMIN_PREFIX}/integration/capability/sdk`, auth: 'cookie', note: '能力接口测试：读取生效制品与指纹' },
        { method: 'POST', path: `${ADMIN_PREFIX}/integration/capability/chat`, auth: 'cookie', note: '能力接口测试：代调用能力对话（SSE，跳过指纹与 authorize）' },
        { method: 'GET', path: '/bizbridge/admin/', auth: 'cookie', note: '管理台页面（SPA，非 API）' },
      ],
      notes: [
        '管理面以 POST + JSON 为主，动作由 body.action 区分（缺省 list）；例外：制品上传为原始字节（query 传 slug/version/description，x-file-name 传文件名），制品下载与页面为 GET，管理会话登出为 DELETE',
        '提示词模板三态：草稿可编辑、可被接入测试的 promptVersion 预览；已发布内容冻结，修改须保存为新版本；生效指针只能指向已发布版本，运行时解析跳过草稿',
        'token 永不落库：管理员会话只存 sha256(token)，登录节流 5 次/5 分钟',
        '接入测试的代调用身份只能模拟该 client 已登记的 scope，管理员身份不放宽业务权限',
        'POST /bizbridge/api/v1/callback-test/receive 仅调度器内部投递使用（内部令牌），不对外开放',
      ],
    },
  ]
}
