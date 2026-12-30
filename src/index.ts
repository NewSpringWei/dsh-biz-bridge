/**
 * dsh-biz-bridge 插件入口（§5/§6/§7/§8）。
 *
 * - name / inject / Config / apply：函数式插件规范（对齐 webhook-github 等
 *   DSH 既有插件；Config schema 与 DEFAULTS 一一对应，见 config.ts）。
 * - 注入清单按设计 §5.1 收敛为：['agents', 'sessions', 'sessionPersistence', 'webServer']。
 *   说明：DSH 各 base-backed profile 实际会经 '@deepseek-ai/cordis-plugin-timer'
 *   提供 `timer` 服务（可用性成立，注入亦可），但本插件仍选择不注入 timer——调度器
 *   与回收器定时统一在 ctx.effect() 内用 setInterval 管理（设计 §7.2“受管定时器”的
 *   effect 包裹形态），语义等价且不依赖额外插件行。
 * - 生命周期：ctx.effect 注册路由/定时/监听；卸载时 hub 取消 + pool dispose
 *   + db close；激活时先执行 §7.3 救援再启动调度。
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-persistence'
import type {} from '@deepseek-ai/dsh-host-webserver'
import { mkdirSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { randomBytes, randomUUID } from 'node:crypto'
import { NonceCache, SignatureVerifier } from './core/auth.ts'
import { fingerprint, loadClients } from './core/clients-store.ts'
import { ClientRegistry } from './biz/client-registry.ts'
import { AdminAuth } from './biz/admin-auth.ts'
import { AuditLog } from './biz/audit.ts'
import { CapabilityStore } from './biz/capability-store.ts'
import { CapabilityGrantStore } from './biz/capability-grant.ts'
import { ArtifactStore } from './biz/artifact-store.ts'
import { PromptTemplate } from './biz/prompt-template.ts'
import { SkillRepositoryClient } from './biz/skill-repository.ts'
import { SkillRepositorySettingsStore } from './biz/skill-repository-settings.ts'
import { SpeechTranscriber } from './core/speech.ts'
import { readSpeechToText } from './dsh/speech.ts'
import { QuotaMeter } from './biz/quota.ts'
import { Authorizer } from './biz/authorize.ts'
import { ContextStore } from './biz/context-store.ts'
import { ContextProvider } from './biz/context-provider.ts'
import { CONTEXT_BYTES, CONTEXT_CONFIG_DEFAULTS, CONTEXT_TIMEOUT_MS } from './biz/context-contract.ts'
import { McpContextClient } from './http/mcp-context-client.ts'
import { loadStaticFiles } from './http/admin-page.ts'
import {
  clientWorkspaceDir, normalizeConfig, resolveRuntimeLayout, type RawConfig, type ResolvedConfig,
} from './config/config.ts'
import { openBridgeDb } from './core/db.ts'
import { createAttachmentAdmission, createSessionGateway, createUserMessageFactory } from './dsh/gateway.ts'
import { applyAgentSecurityPolicy } from './core/agent-policy.ts'
import { applyOutputProtocolPolicy } from './core/output-protocol.ts'
import { OutputValidationRegistry } from './core/output-registry.ts'
import { OUTPUT_TOOL_DEFINITION, createOutputToolHandler } from './core/output-tool.ts'
import { createHttpAttachmentFetcher } from './core/attachments.ts'
import { migrateLegacyInboundAttachments } from './core/attachment-flow.ts'
import { BridgeUploadStore } from './core/upload-store.ts'
import { createBridgeHandler } from './http/http-api.ts'
import { rescueProcessing } from './core/rescue.ts'
import type { LoggerLike } from './shared/runtime.ts'
import { AgentPool } from './core/session-bridge.ts'
import { RunHub } from './core/runner.ts'
import { CallbackScheduler } from './core/scheduler.ts'
import { FileLogger } from './core/logger.ts'
import { decodeAssistantStreamFrame, decodeSessionEvent, type AssistantStreamFrameLike, type SessionEventLike } from './dsh/gateway.ts'
import { modelCatalogSummary } from './core/models-config.ts'
import { syncModelProviders, type ModelSyncOutcome, type ModelSyncSource, type ModelSyncState } from './core/models-sync.ts'
import { createRuntimeControl } from './service/runtime-endpoint.ts'
import { BRIDGE_PREFIX_PATH, createServiceRoutes } from './service/service-routes.ts'

/** 配置 schema 的 TS 接口（设计 §8.1 的扁平形态）。 */
export interface Config {
  runtime?: RawConfig['runtime']
  database?: RawConfig['database']
  auth?: RawConfig['auth']
  scheduler?: RawConfig['scheduler']
  http?: RawConfig['http']
  models?: RawConfig['models']
  security?: RawConfig['security']
  attachments?: RawConfig['attachments']
  biz?: RawConfig['biz']
}

/** 配置 schema：缺省值与 config.ts DEFAULTS 保持一致（双源防漂移注释）。 */
export const Config: z<Config> = z.object({
  runtime: z.object({
    // 单一磁盘根；其下派生 data/（SQLite）、logs/（运行日志）、workspace/<clientId>/（会话工作区）
    path: z.string().default('./runtime'),
  }).default({ path: './runtime' }),
  database: z.object({
    journalMode: z.string().default('WAL'),
    busyTimeout: z.natural().default(5000),
  }).default({ journalMode: 'WAL', busyTimeout: 5000 }),
  auth: z.object({
    timestampWindow: z.natural().default(300),
    nonceCacheSize: z.natural().min(100).default(10000),
    clients: z.array(z.object({
      clientId: z.string().required(),
      publicKey: z.string().required(),
      scope: z.array(z.union([z.const('stream'), z.const('callback'), z.const('admin')])).required(),
    })).default([]),
  }).default({ timestampWindow: 300, nonceCacheSize: 10000, clients: [] }),
  scheduler: z.object({
    pollInterval: z.natural().min(1).default(2),
    maxConcurrency: z.natural().min(1).default(5),
    callbackTimeout: z.natural().min(1).default(30),
    maxRetry: z.natural().default(3),
    retryInterval: z.natural().min(1).default(30),
  }).default({ pollInterval: 2, maxConcurrency: 5, callbackTimeout: 30, maxRetry: 3, retryInterval: 30 }),
  http: z.object({
    sseKeepalive: z.natural().min(1).default(15),
  }).default({ sseKeepalive: 15 }),
  models: z.object({
    // 承载 provider 路由的宿主条目 id（dsh-base 的 llm-pi-ai 行）；见 config.ts 同名注释
    settingsNamespace: z.string().default('llm-pi-ai'),
    // 启动时同步 provider 段的源 profile 名（空 = 不同步）；便携包设 'web'
    syncFromProfile: z.string().default(''),
  }).default({ settingsNamespace: 'llm-pi-ai', syncFromProfile: '' }),
  security: z.object({
    policySection: z.boolean().default(true),
    denyTools: z.array(z.string()).default([]),
    sandboxMode: z.union([z.const('default'), z.const('read-only'), z.const('workspace-write')]).default('default'),
  }).default({ policySection: true, denyTools: [], sandboxMode: 'default' }),
  attachments: z.object({
    enabled: z.boolean().default(true),
    fetchTimeout: z.natural().min(1).default(30),
    maxItems: z.natural().min(1).default(10),
    maxFileBytes: z.natural().min(1).default(32 * 1024 * 1024),
    maxTotalBytes: z.natural().min(1).default(64 * 1024 * 1024),
    allowedHosts: z.array(z.string()).default([]),
    denyInternalHosts: z.boolean().default(true),
    allowInternalCallbackHosts: z.boolean().default(false),
    maxRedirects: z.natural().default(5),
    outbound: z.object({
      enabled: z.boolean().default(true),
      maxFiles: z.natural().min(1).default(20),
      maxFileBytes: z.natural().min(1).default(32 * 1024 * 1024),
      exclude: z.array(z.string()).default(['attachments', 'node_modules', '.git', '.ssh', '.aws', '.kube', '.gnupg', '.docker']),
      sensitivePatterns: z.array(z.string()).default(['.env*', '*.pem', '*.key', '*.p12', '*.pfx', '*.jks', '*.keystore', '*.shadow']),
    }).default({
      enabled: true,
      maxFiles: 20,
      maxFileBytes: 32 * 1024 * 1024,
      exclude: ['attachments', 'node_modules', '.git', '.ssh', '.aws', '.kube', '.gnupg', '.docker'],
      sensitivePatterns: ['.env*', '*.pem', '*.key', '*.p12', '*.pfx', '*.jks', '*.keystore', '*.shadow'],
    }),
  }).default({
    enabled: true,
    fetchTimeout: 30,
    maxItems: 10,
    maxFileBytes: 32 * 1024 * 1024,
    maxTotalBytes: 64 * 1024 * 1024,
    allowedHosts: [],
    denyInternalHosts: true,
    allowInternalCallbackHosts: false,
    maxRedirects: 5,
    outbound: {
      enabled: true,
      maxFiles: 20,
      maxFileBytes: 32 * 1024 * 1024,
      exclude: ['attachments', 'node_modules', '.git', '.ssh', '.aws', '.kube', '.gnupg', '.docker'],
      sensitivePatterns: ['.env*', '*.pem', '*.key', '*.p12', '*.pfx', '*.jks', '*.keystore', '*.shadow'],
    },
  }),
  // 业务能力平台（P4）：只放"与根级服务相关"的项；client/能力/制品/模板/用量/审计落 SQLite（D1）
  biz: z.object({
    // SDK 制品落盘根；空 = <runtime>/capabilities（见 config.ts resolveRuntimeLayout）
    capabilitiesDir: z.string().default(''),
    // 单个 SDK 制品字节上限（默认 2 MiB）
    artifactMaxBytes: z.natural().min(1).default(2 * 1024 * 1024),
    // 业务系统阻断性 authorize 回调超时（毫秒）
    authorizeTimeoutMs: z.natural().min(1).default(2000),
    // 管理员密码哈希 scrypt$<salt_hex>$<hash_hex>；空 = 不开放密码登录（只认 RSA admin client）
    adminPasswordHash: z.string().default(''),
    // 管理面 session 有效期（毫秒，默认 8h）
    sessionTtlMs: z.natural().min(1).default(8 * 60 * 60 * 1000),
    // 上下文拓展接口（v0.3，0.2.2）：超时/字节上限/受信源/是否允许私网地址/快照保留策略
    context: z.object({
      timeoutMs: z.natural().min(CONTEXT_TIMEOUT_MS.min).default(CONTEXT_CONFIG_DEFAULTS.timeoutMs),
      maxBytes: z.natural().min(1).default(CONTEXT_CONFIG_DEFAULTS.maxBytes),
      trustedOrigins: z.array(z.string()).default([]),
      allowPrivateAddresses: z.boolean().default(false),
      snapshotRetentionDays: z.natural().min(1).default(CONTEXT_CONFIG_DEFAULTS.snapshotRetentionDays),
      snapshotMaxRows: z.natural().min(1).default(CONTEXT_CONFIG_DEFAULTS.snapshotMaxRows),
      snapshotMaxBytes: z.natural().min(1024).default(CONTEXT_CONFIG_DEFAULTS.snapshotMaxBytes),
    }).default({
      timeoutMs: CONTEXT_CONFIG_DEFAULTS.timeoutMs,
      maxBytes: CONTEXT_CONFIG_DEFAULTS.maxBytes,
      trustedOrigins: [],
      allowPrivateAddresses: false,
      snapshotRetentionDays: CONTEXT_CONFIG_DEFAULTS.snapshotRetentionDays,
      snapshotMaxRows: CONTEXT_CONFIG_DEFAULTS.snapshotMaxRows,
      snapshotMaxBytes: CONTEXT_CONFIG_DEFAULTS.snapshotMaxBytes,
    }),
    // 技能仓库（SkillRepository 对外只读 API）接入；baseUrl 为空 = 未启用远程获取
    skillRepository: z.object({
      baseUrl: z.string().default(''),
      timeoutMs: z.natural().min(100).default(5000),
    }).default({ baseUrl: '', timeoutMs: 5000 }),
    // 语音转写（DSH 可选语音输入插件）接入；providerId/language 为空 = 沿用 DSH 语音输入的当前选择
    speech: z.object({
      enabled: z.boolean().default(true),
      maxAudioBytes: z.natural().min(46).default(2 * 1024 * 1024),
      maxDurationSeconds: z.natural().min(1).default(60),
      timeoutMs: z.natural().min(1000).default(120_000),
      providerId: z.string().default(''),
      language: z.string().default(''),
    }).default({
      enabled: true,
      maxAudioBytes: 2 * 1024 * 1024,
      maxDurationSeconds: 60,
      timeoutMs: 120_000,
      providerId: '',
      language: '',
    }),
  }).default({
    capabilitiesDir: '',
    artifactMaxBytes: 2 * 1024 * 1024,
    authorizeTimeoutMs: 2000,
    adminPasswordHash: '',
    sessionTtlMs: 8 * 60 * 60 * 1000,
    context: {
      timeoutMs: CONTEXT_CONFIG_DEFAULTS.timeoutMs,
      maxBytes: CONTEXT_CONFIG_DEFAULTS.maxBytes,
      trustedOrigins: [],
      allowPrivateAddresses: false,
      snapshotRetentionDays: CONTEXT_CONFIG_DEFAULTS.snapshotRetentionDays,
      snapshotMaxRows: CONTEXT_CONFIG_DEFAULTS.snapshotMaxRows,
      snapshotMaxBytes: CONTEXT_CONFIG_DEFAULTS.snapshotMaxBytes,
    },
    skillRepository: { baseUrl: '', timeoutMs: 5000 },
    speech: {
      enabled: true,
      maxAudioBytes: 2 * 1024 * 1024,
      maxDurationSeconds: 60,
      timeoutMs: 120_000,
      providerId: '',
      language: '',
    },
  }),
})

export const name = 'dsh-biz-bridge'

/** 真实 DSH host 上存在的注入服务（见文件头注释，timer 不注入）。 */
export const inject = ['agents', 'sessions', 'sessionPersistence', 'webServer', 'llm', 'sessionQuery']

export function apply(ctx: Context, rawConfig: Config): void {
  // 1. 配置归一化（defense-in-depth；schema 已做缺省化）
  const config = normalizeConfig(rawConfig as RawConfig)
  const logger: LoggerLike = {
    info: (message, ...args) => ctx.logger.info(`[bizbridge] ${message}`, ...args),
    warn: (message, ...args) => ctx.logger.warn(`[bizbridge] ${message}`, ...args),
    error: (message, ...args) => ctx.logger.error(`[bizbridge] ${message}`, ...args),
  }
  // base-only 组合可能没有把 ctx.logger 接到终端的消费者；关键启动信息额外走
  // console，保证独立进程在终端可见（web 等自带日志源的场景不依赖 console）。
  const say = (message: string): void => {
    logger.info(message)
    try { console.log(`[dsh-biz-bridge] ${message}`) } catch { /* ignore */ }
  }
  say(`activating with config ${JSON.stringify(skipSecrets(config))}`)

  // 2. 存储层 + 激活时救援（§7.3）+ 过期数据清理
  //    磁盘布局：单一 runtime 根 → data/logs/workspace 子目录（派生见 resolveRuntimeLayout）
  const layout = resolveRuntimeLayout(config.runtime.path)
  mkdirSync(layout.logsDir, { recursive: true })
  mkdirSync(layout.workspaceDir, { recursive: true })
  mkdirSync(layout.attachmentsDir, { recursive: true })
  mkdirSync(layout.clientsDir, { recursive: true })
  // 文件日志在**首次使用之前**创建：清理分支与 agent 安全策略都写它（此前声明在使用点
  // 之后，仅因清理计数为 0 才未触发 TDZ 错误）。
  const fileLogger = new FileLogger(layout.logsDir)
  fileLogger.info('startup', 'plugin activating', { config: skipSecrets(config) as Record<string, unknown> })
  // 一次性数据迁移：历史入站附件原本落在 client 工作区根下，统一移到私有附件区，
  // 避免同业务下其他会话从工作区看到这些附件。重复执行无副作用。
  try {
    const migrated = migrateLegacyInboundAttachments({
      workspaceDir: layout.workspaceDir,
      attachmentsRoot: layout.attachmentsDir,
    })
    if (migrated.moved > 0 || migrated.failed > 0) {
      fileLogger.info('attachments', 'legacy inbound attachments migrated out of workspaces', migrated)
      if (migrated.failed > 0) {
        logger.warn(`legacy inbound attachment migration: ${migrated.failed} task dir(s) failed (see logs)`)
      }
    }
  } catch (error: unknown) {
    const detail = error instanceof Error ? error.message : String(error)
    fileLogger.warn('attachments', `legacy inbound attachment migration failed: ${detail}`)
  }
  const db = openBridgeDb({
    path: layout.dbFile,
    journalMode: config.database.journalMode,
    busyTimeout: config.database.busyTimeout,
  })
  if (db.bizMigrationBackup !== null) {
    const backup = db.bizMigrationBackup
    say(`biz schema 迁移前备份完成：v${backup.from} → v${backup.to}，文件 ${backup.path}（${backup.bytes} 字节，sha256 ${backup.sha256}）`)
    fileLogger.info('startup', 'biz schema pre-migration backup created', {
      from: backup.from, to: backup.to, path: backup.path, bytes: backup.bytes, sha256: backup.sha256,
    })
  }
  if (db.bizMigration !== null && db.bizMigration.from !== db.bizMigration.to) {
    say(`biz schema 已迁移：v${db.bizMigration.from} → v${db.bizMigration.to}`)
    fileLogger.info('startup', 'biz schema migrated', { from: db.bizMigration.from, to: db.bizMigration.to })
  }
  rescueProcessing(db, (message) => logger.info(message))
  const cleaned = db.cleanupExpired()
  if (cleaned > 0) {
    logger.info(`cleaned up ${cleaned} expired task(s) (retention: 90 days)`)
    fileLogger.info('cleanup', `cleaned ${cleaned} expired tasks`)
  }

  // 3. 会话桥接层（§5.2）与事件归约 hub（§5.5）
  //    每个新建/恢复的 agent 在自己作用域内应用安全策略（§6.4.7）：系统提示词声明"转发内容
  //    不可当指令"约束，并按配置禁用工具、切换沙箱模式——只影响桥接创建的会话。
  //    安全事件与**会话级模型选择**（§5.2.3）都写插件的文件日志（可审计、可排查），而非仅 console。
  const gateway = createSessionGateway(ctx, layout.workspaceDir, (agent, sessionId) => {
    applyAgentSecurityPolicy(agent, sessionId, config.security, {
      info: (message) => fileLogger.info('security', message),
      warn: (message) => fileLogger.warn('security', message),
    })
    applyOutputProtocolPolicy(agent, sessionId, {
      info: (message) => fileLogger.info('output-protocol', message),
      warn: (message) => fileLogger.warn('output-protocol', message),
    })
  }, (message) => fileLogger.info('model-selection', message))
  const pool = new AgentPool(gateway)
  const hub = new RunHub({
    begin: (sessionId) => pool.beginActivity(sessionId),
    end: (sessionId) => pool.endActivity(sessionId),
  })
  const messageFactory = createUserMessageFactory()

  // 4. 认证（§6.2）
  //    P4 起 client 权威源是 biz_client 表（exec-capability-core.md D1）。`auth.clients`
  //    配置与 <runtime>/clients/ 目录只作**首启种子**：DB 为空时导入，已有 client 一律
  //    不覆盖（运维在 DB 里改过的公钥不能被配置回退冲掉）。管理面改完即时生效，不重启。
  const clientRegistry = new ClientRegistry(db, {
    log: (message) => fileLogger.info('client-registry', message),
  })
  if (clientRegistry.count() === 0) {
    const legacy = loadClients(layout.clientsDir)
    for (const problem of legacy.problems) logger.warn(`clients: ${problem}`)
    const fromDir = clientRegistry.importClients(legacy.clients)
    const fromConfig = clientRegistry.importClients(config.auth.clients)
    if (fromDir.inserted + fromConfig.inserted > 0) {
      say(`clients seeded: ${fromDir.inserted} from ${layout.clientsDir}, ${fromConfig.inserted} from config`)
    }
  }
  say(`clients: ${clientRegistry.count()} active from biz_client`)
  const verifier = new SignatureVerifier([], config.auth.timestampWindow, clientRegistry.asLookup())

  // 4b. 业务平台存储件（P4 S3）与管理面会话（D3/D5）。
  const auditLog = new AuditLog(db, { log: (message) => fileLogger.info('audit', message) })
  mkdirSync(config.biz.capabilitiesDir, { recursive: true })
  const capabilityStore = new CapabilityStore(db, {
    audit: auditLog,
    log: (message) => logger.info(`capability-store: ${message}`),
  })
  const capabilityGrantStore = new CapabilityGrantStore(db, {
    audit: auditLog,
    log: (message) => logger.info(`capability-grant: ${message}`),
  })
  const artifactStore = new ArtifactStore(db, {
    rootDir: config.biz.capabilitiesDir,
    maxBytes: config.biz.artifactMaxBytes,
    audit: auditLog,
    log: (message) => logger.info(`artifact-store: ${message}`),
  })
  const promptTemplate = new PromptTemplate(db, {
    audit: auditLog,
    log: (message) => logger.info(`prompt-template: ${message}`),
  })
  // 技能仓库只读客户端：baseUrl 为空时不发起任何远程请求（管理台的远程导入入口会提示未配置）。
  const skillRepository = new SkillRepositoryClient({
    baseUrl: config.biz.skillRepository.baseUrl,
    timeoutMs: config.biz.skillRepository.timeoutMs,
    log: (message) => fileLogger.info('skill-repository', message),
  })
  // 管理台可覆盖的技能仓库配置（数据库优先于 profile 默认；schema v11 biz_setting）。
  const skillRepositorySettings = new SkillRepositorySettingsStore(db, { audit: auditLog })
  // 语音转写：作为 DSH 语音服务的第二个消费者（可选；每次请求实时读取，语音插件可动态启用）。
  const speech = new SpeechTranscriber(
    () => readSpeechToText(ctx),
    config.biz.speech,
    (message, detail) => fileLogger.info('speech', message, detail),
  )
  const quotaMeter = new QuotaMeter(db)
  const authorizer = new Authorizer({
    clients: clientRegistry,
    timeoutMs: config.biz.authorizeTimeoutMs,
    audit: auditLog,
    log: (message) => fileLogger.info('authorize', message),
  })
  // 上下文拓展接口（v0.3，0.2.2）：来源声明/快照存储 + 取数内核（MCP Client 注入）。
  const contextStore = new ContextStore(db, auditLog)
  const contextMcpClient = new McpContextClient({
    log: {
      info: (message) => fileLogger.info('context', String(message)),
      warn: (message) => fileLogger.warn('context', String(message)),
      error: (message) => fileLogger.error('context', String(message)),
    },
  })
  const contextProvider = new ContextProvider({
    store: contextStore,
    client: contextMcpClient,
    config: config.biz.context,
  })
  const runContextCleanup = (label: string): void => {
    try {
      const cleaned = contextStore.cleanupSnapshots({
        retentionDays: config.biz.context.snapshotRetentionDays,
        maxRows: config.biz.context.snapshotMaxRows,
        maxBytes: config.biz.context.snapshotMaxBytes,
      })
      const deleted = cleaned.expiredDeleted + cleaned.overflowDeleted + cleaned.oversizeDeleted
      if (deleted > 0) {
        fileLogger.info('cleanup', `context snapshots cleanup (${label}): removed ${deleted} row(s), remaining ${cleaned.remaining}`, {
          expired: cleaned.expiredDeleted, overflow: cleaned.overflowDeleted, oversize: cleaned.oversizeDeleted, remaining: cleaned.remaining,
        })
      }
    } catch (error) {
      fileLogger.warn('cleanup', `context snapshots cleanup (${label}) failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  runContextCleanup('startup')
  say(`上下文拓展接口就绪：timeoutMs=${config.biz.context.timeoutMs}，maxBytes=${config.biz.context.maxBytes}，` +
    `allowPrivateAddresses=${config.biz.context.allowPrivateAddresses}，快照保留 ${config.biz.context.snapshotRetentionDays} 天 / ≤${config.biz.context.snapshotMaxRows} 行 / ≤${config.biz.context.snapshotMaxBytes} 字节`)
  const adminAuth = new AdminAuth(db, {
    passwordHash: config.biz.adminPasswordHash,
    sessionTtlMs: config.biz.sessionTtlMs,
    log: (message) => fileLogger.info('admin', message),
  })
  say(`biz 平台就绪：capabilities=${config.biz.capabilitiesDir}；管理员登录${adminAuth.configured ? '已启用' : '未配置（biz.adminPasswordHash 为空）'}`)
  const nonceSeen = new NonceCache(config.auth.nonceCacheSize, config.auth.timestampWindow)

  // 5. 跨 profile 模型同步（models.syncFromProfile）：启动时必须检查一次。
  //    两个 profile 是两个进程、没有 IPC——唯一通道是读对方的补丁文件；只读源、只写本 profile，
  //    失败保留上一份可用集合（见 core/models-sync.ts）。
  const syncState: ModelSyncState = {}
  const syncSource = resolveModelSyncSource(ctx, config.models.syncFromProfile)
  const runModelSync = (): Promise<ModelSyncOutcome> => syncModelProviders({
    settings: ctx.get('settings'),
    namespace: config.models.settingsNamespace,
    source: syncSource,
    state: syncState,
    log: (level, message) => (level === 'warn' ? logger.warn(message) : say(message)),
  })
  if (config.models.syncFromProfile !== '' && syncSource === undefined) {
    say(`警告：models.syncFromProfile=${config.models.syncFromProfile} 已配置，`
      + '但当前进程没有 profileContext（不是 dsh 启动的 profile），无法定位源补丁——本次不同步')
  }

  // 6. 调度器（§7）
  const outputRegistry = new OutputValidationRegistry()
  const runtime = {
    config,
    db,
    pool,
    hub,
    outputRegistry,
    gateway,
    messageFactory,
    // 附件转接（§6.4.4/§6.4.5）：准入端口按需探测宿主服务，拉取端口走全局 fetch，
    // 文件读取与工作目录都锚定 per-client workspace（业务隔离边界）。
    attachmentAdmission: createAttachmentAdmission(ctx),
    attachmentFetcher: createHttpAttachmentFetcher({
      denyInternalHosts: config.attachments.denyInternalHosts,
      maxRedirects: config.attachments.maxRedirects,
    }),
    // 方案 A：SDK 直传的附件按 client 归属暂存在进程内，chat 只带引用 id。
    uploadStore: new BridgeUploadStore(),
    readWorkspaceFile: async (absolutePath: string) => new Uint8Array(await readFile(absolutePath)),
    clientWorkspaceOf: (clientId: string) => clientWorkspaceDir(layout.workspaceDir, clientId),
    sessionWorkspaceOf: (sessionId: string) => gateway.resolvedWorkspaceOf(sessionId),
    attachmentsRoot: layout.attachmentsDir,
    newAttachmentId: () => randomUUID(),
    verifier,
    nonceSeen,
    logger,
    llm: ctx.llm,
    // 配置面：provider 路由由本 profile 的 settings 段供给（models.settingsNamespace）。
    // 非强依赖——缺失时模型配置面只读，模型目录照常。
    settings: ctx.get('settings'),
    syncModels: () => runModelSync(),
    sessionQuery: ctx.get('sessionQuery'),
    fileLogger,
    staticFiles: loadStaticFiles((message) => logger.info(message)),
    // 回调测试接收器的内部令牌：仅本进程调度器持有，用于拒绝任何外部写入（F2）。
    callbackTestToken: randomBytes(32).toString('hex'),
    // 业务平台（P4）：管理面会话与能力/制品/模板/用量/审计存储。
    adminAuth,
    clientRegistry,
    capabilityStore,
    capabilityGrantStore,
    artifactStore,
    promptTemplate,
    skillRepository,
    skillRepositorySettings,
    speech,
    quotaMeter,
    auditLog,
    authorizer,
    contextStore,
    contextProvider,
  }
  // 5b. 附件服务探测（非强依赖）：缺失时只影响带附件的请求，纯文本路径照常。
  if (ctx.get('attachments') === undefined) {
    logger.warn('attachments service is not mounted: inbound attachments will be rejected (mount @deepseek-ai/dsh-attachment-local)')
  } else if (config.attachments.enabled) {
    say(`附件转接已启用：入站 ≤${config.attachments.maxItems} 个/请求、≤${Math.floor(config.attachments.maxFileBytes / (1024 * 1024))} MiB/文件；出站产物发现${config.attachments.outbound.enabled ? '已开启' : '已关闭'}`)
  }
  // 5c. 安全策略生效性检查（配置组合矛盾会让防护名存实亡，故在启动时明说）。
  if (config.security.sandboxMode === 'read-only') {
    if (config.attachments.outbound.enabled) {
      say('警告：security.sandboxMode=read-only 与 attachments.outbound.enabled 同时启用——agent 无法写文件，出站产物将始终为空')
    }
    if (ctx.get('sandboxPolicy') === undefined) {
      say('警告：security.sandboxMode=read-only 已配置，但宿主未挂载 sandboxPolicy——只读约束不会生效')
    } else {
      say('安全策略：桥接会话沙箱模式 = read-only（拒绝一切写入与删除）')
    }
  }
  if (config.security.denyTools.length > 0) {
    say(`安全策略：桥接会话禁用工具 ${config.security.denyTools.join(', ')}`)
  }
  // 5d. 启动时同步模型配置（必须做的检查）：失败只告警，绝不清空目录。
  void runModelSync().then((outcome) => {
    if (outcome.status === 'failed') {
      logger.warn(`模型配置同步失败：${outcome.reason}（保留上一份可用集合）`)
    } else if (outcome.status === 'skipped' && syncSource !== undefined) {
      logger.info(`模型配置未同步：${outcome.reason}`)
    }
  }).catch((error: unknown) => {
    logger.warn(`模型配置同步异常：${error instanceof Error ? error.message : String(error)}`)
  })
  // 5e. 模型目录可见性（§6.5）：headless profile 的 provider 来自**本 profile** 的 settings 段，
  //     配错作用域时目录只表现为"少一个 provider"、毫无提示——启动日志是唯一一定有人看的地方。
  //     延迟一拍：provider 行由各自的插件注册，可能晚于本插件激活。
  ctx.effect(() => {
    const MODEL_CATALOG_SUMMARY_DELAY_MS = 1000
    const timer = setTimeout(() => {
      void modelCatalogSummary(ctx.llm).then((catalog) => {
        say(`模型目录：${catalog.text}`)
        if (catalog.providerCount <= 1) {
          say('提示：本 profile 只注册了默认 provider。若要用网页（dsh-web）里配的其它模型，'
            + `把它们写进本 profile 的模型配置（POST /bizbridge/api/v1/admin/models/providers，见 docs/config.md §models）`)
        }
      }).catch((error: unknown) => {
        logger.warn(`model catalog summary unavailable: ${error instanceof Error ? error.message : String(error)}`)
      })
      if (ctx.get('settings') === undefined) {
        say('警告：宿主未挂载 settings 服务——模型配置面只读，provider 路由需手工写进本 profile 的 cordis.patch.yml')
      }
    }, MODEL_CATALOG_SUMMARY_DELAY_MS)
    timer.unref?.()
    return () => clearTimeout(timer)
  }, 'dsh-biz-bridge: model catalog summary')
  // 5f. 结构化输出校验工具（JSON 输出协议）：模型返回前必须调用它；
  //     证据按会话写入 registry，流式/回调 gate 用 sha256 核对「校验的就是最终文本」。
  //     软注入：profile 没有 tools 服务时只告警，不影响其余桥接能力。
  if (ctx.get('tools') === undefined) {
    logger.warn('tools service is not mounted: validate_structured_output will be unavailable (structured output gate will reject unvalidated answers)')
  }
  ctx.inject(['tools'], (toolsCtx) => {
    try {
      const tools = (toolsCtx as unknown as { tools: { register(definition: unknown): () => void } }).tools
      const dispose = tools.register({
        ...OUTPUT_TOOL_DEFINITION,
        execute: createOutputToolHandler(outputRegistry),
      })
      toolsCtx.effect(() => dispose, 'dsh-biz-bridge: validate_structured_output tool')
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      logger.error('validate_structured_output tool registration failed: ' + message)
    }
  })

  const scheduler = new CallbackScheduler(runtime)

  // 6. 全局事件监听（ACP 桥接同款：插件级 ctx.on + 按 session 路由/所有权过滤）。
  //    会话串行（§5.8）保证同一 session 至多一个 ActiveRun，事件天然不串流。
  //    session/event 先经 gateway 的 decode 归一化（DSH 0.1.7 / 会话日志 v4；内嵌 stream 模型未变），
  //    runner 只消费与 DSH 版本解耦的 TurnEvent。
  // 6b. 实时 token 增量：DSH 在模型生成过程中用 'agent/assistant-stream' 逐帧（start/chunk/end）
  //     发布 assistant 增量——session-controller 的 Web 实时通道同源。session/event 里的
  //     assistant/message 与 assistant/attempt 要等消息完成才带内嵌 stream，只靠它 SSE 只能事后
  //     回放（实测首包 17.5s、之后 0.23s 全到）；接上实时帧后 chunk 即刻进 hub → SSE 逐块转发。
  //
  //     去重：实时帧已把增量发过一遍，完成事件再展开 stream 会重复同一段文本。按会话记
  //     "本轮有实时帧"标记：有标记时丢弃解码自消息/attempt 的 text-delta/reasoning-delta
  //     （只保留 assistant-message 的全文与 usage 作 result 兜底），turn/end 时清标记。
  //     agent 作用域事件需要 global 监听（与 session-controller 的全局监听一致）。
  const liveStreamSessions = new Set<string>()
  const liveStreamTurns = new Map<string, number>()
  ctx.on('agent/assistant-stream', ({ agent, frame }: { agent: { session: { id: string } }; frame: AssistantStreamFrameLike }) => {
    const sessionId = agent.session.id
    // start 帧声明本轮 turn（chunk 帧不带 turn，得靠它记住）
    if (frame.type === 'start') {
      if (typeof frame.turn === 'number') liveStreamTurns.set(sessionId, frame.turn)
      liveStreamSessions.add(sessionId)
      return
    }
    if (frame.type !== 'chunk') return
    const turn = liveStreamTurns.get(sessionId)
    if (turn === undefined) return
    liveStreamSessions.add(sessionId)
    for (const turnEvent of decodeAssistantStreamFrame(frame, turn)) hub.onSessionEvent(sessionId, turnEvent)
  }, { global: true })
  ctx.on('session/event', (session, event: SessionEventLike) => {
    const sessionId = session.header.id
    const live = liveStreamSessions.has(sessionId)
    for (const turnEvent of decodeSessionEvent(event)) {
      if (live && (turnEvent.type === 'text-delta' || turnEvent.type === 'reasoning-delta')) continue
      hub.onSessionEvent(sessionId, turnEvent)
    }
    if (event.type === 'turn/end') {
      liveStreamSessions.delete(sessionId)
      liveStreamTurns.delete(sessionId)
    }
  })
  ctx.on('agent/inbox/claimed', ({ agent, message, turn }: { agent: { session: { id: string } }; message: { id: string }; turn: number }) => {
    hub.onMessageClaimed(agent.session.id, message.id, turn)
  })
  ctx.on('agent/error', ({ agent, error }: { agent: { session: { id: string } }; error: unknown }) => {
    hub.onAgentError(agent.session.id, error)
  })

  // 7. HTTP 路由（§6.1 prefix 路由 + 静态管理页，effect 包裹）
  // 7b. 服务控制面（P3）：写实例记录 + health / shutdown 两条 exact 路由。
  //     - exact 优先于上面的 /bizbridge prefix，两条各只占一种方法。
  //     - shutdown 只认「按 service_instance_log 最后一条 started 行现算的 esign」
  //       （只给同 DSH_HOME 的 panel 用）；拿到后先让响应刷出，再取消活动 run、
  //       关库、补一条 stopped 记录、退出进程。
  const profileName = (() => {
    const profileContext = ctx.get('profileContext') as { name?: unknown } | undefined
    return typeof profileContext?.name === 'string' && profileContext.name !== '' ? profileContext.name : null
  })()
  const control = createRuntimeControl({
    port: ctx.webServer.port,
    host: ctx.webServer.host,
    runtimeRoot: layout.root,
    logsDir: layout.logsDir,
    dbFile: layout.dbFile,
    profile: profileName,
    onShutdown: () => {
      try {
        hub.cancelAll('service shutdown')
      } catch {
        // 取消失败不阻止退出
      }
      try {
        db.close()
      } catch {
        // 已关闭
      }
    },
  })
  ctx.effect(() => () => control.dispose(), 'dsh-biz-bridge: service instance log cleanup')

  // 7b. HTTP 路由（§6.1 prefix 路由 + §6.2 静态管理页 + 控制面，effect 包裹）。
  //     DSH 0.3.0 起 WebRoute.auth 默认 required；外部业务请求没有宿主 peer，
  //     3 条路由统一显式声明 anonymous，鉴权由插件自身完成（见 service-routes.ts）。
  const serviceRoutes = createServiceRoutes({
    bridge: createBridgeHandler(runtime),
    control: control.handler,
  })
  ctx.effect(() => {
    const disposers = serviceRoutes.map(route => ctx.webServer.register(route))
    return () => {
      for (const dispose of disposers) dispose()
    }
  }, 'dsh-biz-bridge: HTTP routes')
  fileLogger.info('startup', 'HTTP route registered', { prefix: BRIDGE_PREFIX_PATH })
  fileLogger.info('startup', 'service control surface ready', {
    pid: process.pid,
    port: ctx.webServer.port,
    version: control.version,
    uid: control.uid,
  })

  // 8. 调度轮询（§7.2：effect 包裹的受管 setInterval）
  ctx.effect(() => {
    const timer = setInterval(() => {
      void scheduler.pump()
    }, config.scheduler.pollInterval * 1000)
    timer.unref?.()
    return () => clearInterval(timer)
  }, 'dsh-biz-bridge: scheduler pump')

  // 8b. 兼容老部署：<runtime>/clients/ 目录变化时把**新增** client 补录进 DB。
  //     P4 起 biz_client 是权威源，已存在的 client 不覆盖（要改公钥请走管理面）；
  //     用轮询而非 fs.watch：Windows 上编辑器多为"写临时文件再改名"，watch 会丢事件。
  ctx.effect(() => {
    const CLIENTS_SEED_INTERVAL_MS = 2000
    let last = fingerprint(layout.clientsDir)
    const timer = setInterval(() => {
      const current = fingerprint(layout.clientsDir)
      if (current === last) return
      last = current
      const result = loadClients(layout.clientsDir)
      for (const problem of result.problems) logger.warn(`clients: ${problem}`)
      if (!result.parsed) return
      const imported = clientRegistry.importClients(result.clients)
      if (imported.inserted > 0) say(`clients seeded from directory: ${imported.inserted} new`)
    }, CLIENTS_SEED_INTERVAL_MS)
    timer.unref?.()
    return () => clearInterval(timer)
  }, 'dsh-biz-bridge: clients directory seed')

  // 9. 卸载清理：取消活动 turn → 关闭数据库
  ctx.effect(() => {
    const CLEANUP_INTERVAL_MS = 24 * 60 * 60 * 1000
    const timer = setInterval(() => {
      const cleaned = db.cleanupExpired()
      if (cleaned > 0) {
        logger.info(`daily cleanup: removed ${cleaned} expired task(s)`)
        fileLogger.info('cleanup', `daily cleanup: removed ${cleaned} expired tasks`)
      }
      runContextCleanup('daily')
    }, CLEANUP_INTERVAL_MS)
    timer.unref?.()
    return () => clearInterval(timer)
  }, 'dsh-biz-bridge: daily cleanup')

  // 10. 卸载清理：取消活动 turn → 关闭数据库
  ctx.effect(() => {
    return () => {
      fileLogger.info('startup', 'plugin unloading, cancelling all activities')
      hub.cancelAll('plugin unloading')
      try {
        db.close()
      } catch {
        // already closed
      }
    }
  }, 'dsh-biz-bridge: teardown')

  // 12. 激活后立即泵一轮（接续救援后的 queued 任务）
  void scheduler.pump()

  // 13. 启动完成日志：HTTP 入口（开浏览器属于 web 模式外壳的行为，headless 服务不默认开）
  try {
    // DSH 0.2.1 起 webserver 的 host 只接受**具体网卡地址字面量**（通配地址在加载期即被拒），
    // 而 IPv6 字面量拼进 URL 必须加方括号 —— 自己拼 `http://${host}:${port}` 在 IPv6 绑定下会拼错。
    // 上游为此提供了 `getOrigin()`（协议 + 规范化 host + 监听端口）；有则优先用它，
    // 旧宿主（0.2.0 及以前）没有该方法，回退到原先的拼法。
    const host = ctx.webServer.host === '0.0.0.0' ? '127.0.0.1' : ctx.webServer.host
    const origin = typeof ctx.webServer.getOrigin === 'function'
      ? ctx.webServer.getOrigin()
      : `http://${host}:${ctx.webServer.port}`
    const base = `${origin}/bizbridge`
    say(`HTTP API: ${base}`)
    say(`参考实现: ${base}/static/client.html（接入）`)
  } catch {
    // webServer 尚未就绪时跳过入口打印，不影响插件功能
  }
  say('activated')
  fileLogger.info('startup', 'plugin activated')
}

/**
 * 解析模型同步源：`<DSH_HOME>/profiles/<profile>/cordis.patch.yml`
 * （profile 目录布局与补丁文件名由 dsh 启动器固定，见 app-boot 的 `profile.ts`）。
 *
 * `profileContext` 只在 dsh 启动的 profile 里存在；缺失时（单测、被嵌入）无法定位源，
 * 返回 undefined 而不是猜一个路径。
 */
function resolveModelSyncSource(ctx: Context, profileName: string): ModelSyncSource | undefined {
  if (profileName === '') return undefined
  const profileContext = ctx.get('profileContext') as { home?: unknown } | undefined
  const home = profileContext?.home
  if (typeof home !== 'string' || home === '') return undefined
  const path = join(home, 'profiles', profileName, 'cordis.patch.yml')
  return { profile: profileName, path, read: async () => await readFile(path, 'utf8') }
}

/** 日志脱敏（不打印公钥/私钥等）。 */function skipSecrets(config: ResolvedConfig): Record<string, unknown> {
  return {
    ...config,
    auth: {
      ...config.auth,
      clients: config.auth.clients.map(({ clientId, scope }) => ({ clientId, scope })),
    },
    biz: {
      ...config.biz,
      adminPasswordHash: config.biz.adminPasswordHash === '' ? '' : '[redacted]',
    },
  }
}
