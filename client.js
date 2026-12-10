/**
 * Browser half of dsh-biz-bridge — the P1 read-only panel.
 *
 * Loaded through the Web client module loader (`window.__ModuleLoader__.load`)
 * and registered into the Plugins page. P1 is read-only on purpose: the panel
 * only reports what the Host half already knows (status snapshot, host facts)
 * and never starts a service, opens a database, or touches the filesystem.
 *
 * This file is hand-written and shipped as-is: it lives outside `lib/` so that
 * `tsdown --clean` cannot delete it, and `package.json` exports it directly.
 *
 * Entries:
 * - `sidebar.panellist` + `main`: the sidebar row (after Plugins and Scheduled
 *   Tasks) opens a full page with the read-only status panel;
 * - `settings.plugins.tab`: an optional tab inside Settings → Plugins;
 * - `plugins.bundle.config` renders the same panel inside the plugin detail
 *   page, so the package stays self-describing;
 * - `plugins.detail.section` adds a short compatibility note.
 *
 * No top-level `plugins.tab` is registered on purpose: the Plugins page already
 * lists this package under the installed plugins, and a tab there would take
 * over the slot the host reserves for its own discovery tab. The three optional
 * entries (sidebar, `settings.section`, `settings.plugins.tab`) are all gated by
 * `ui.*` switches and mounted/unmounted at runtime.
 */
window.__ModuleLoader__.load({
  id: 'dsh-biz-bridge',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports

    const React = require('react')
    const { Button, Input, Modal, StateDot, Switch } = require('@deepseek-ai/dsh-client-ui-primitives')
    const h = React.createElement

    /** The bundle package name: the key `plugins.bundle.config` is addressed by. */
    const PACKAGE = 'dsh-biz-bridge'
    /** Locale namespace for this plugin's copy. */
    const NS = 'dsh-biz-bridge'
    /** Main-panel id: the `main` slot key and the sidebar row id. */
    const PANEL_ID = 'bizbridge'
    /** Sidebar row order: Plugins is 0, Scheduled Tasks is 10, this row is 20. */
    const PANEL_ORDER = 20
    /** Settings namespaces to try: the expanded entry id first, then the raw row id. */
    const NAMESPACES = ['include:bizbridge-panel', 'bizbridge-panel', 'include:dsh-biz-bridge', 'dsh-biz-bridge']
    /** Panel routes served by the Host half (see src/panel/routes.ts). */
    const STATUS_URL = '/bizbridge/panel/status'
    const HOST_URL = '/bizbridge/panel/host'
    const INSTANCES_URL = '/bizbridge/panel/instances'
    /** Instance-log page size: the modal shows a short window, newest first. */
    const INSTANCE_PAGE_SIZE = 20
    /** Workspace grouping routes served by the Host half (see src/panel/workspaces.ts). */
    const WORKSPACES_URL = '/bizbridge/panel/workspaces'
    const WORKSPACES_SYNC_URL = '/bizbridge/panel/workspaces/sync'
    const WORKSPACES_ARCHIVE_URL = '/bizbridge/panel/workspaces/archive'

    /** Simplified Chinese and English copy. */
    const LOCALE = {
      zh: {
        title: '业务桥接服务',
        panel: '业务桥接服务',
        tab: '业务桥接服务',
        settingsTab: '业务桥接服务',
        description: '把业务系统接到 DSH 的桥接服务（P3：可在宿主内启动 / 停止并监控）',
        refresh: '刷新',
        refreshing: '读取中…',
        stateTitle: '服务状态',
        stateUnmanaged: '未托管',
        stateManaged: '已托管',
        stateUnknown: '未知',
        stateStarted: '已启动',
        stateStopped: '已停止',
        stateOrphaned: '进程残留',
        stateConflicted: '状态冲突',
        stateExternal: '外部实例',
        actionStart: '启动',
        actionStop: '停止',
        actionStarting: '启动中…',
        actionStopping: '停止中…',
        actionInstances: '实例记录',
        actionOpenTest: '打开测试页',
        openTestHint: '服务运行且健康时才能打开测试页。',
        actionOpenAdmin: '打开管理台',
        openAdminHint: '服务运行且健康时才能打开管理台。',
        runtimeTitle: '运行态',
        runtimePid: 'PID',
        runtimePort: '端口',
        runtimeUptime: '运行时长',
        runtimeVersion: '版本',
        runtimeHealthy: '健康',
        runtimeOrigin: '地址',
        runtimeNone: '服务未运行',
        healthyYes: '正常',
        healthyNo: '异常',
        logTitle: '服务日志',
        logEmpty: '暂无日志',
        logDirLabel: '目录',
        actionOpenLogs: '打开日志文件夹',
        actionOpening: '正在打开…',
        openLogsError: '打开失败',
        openLogsOk: '已在文件管理器中打开',
        openLogsFailTitle: '打开日志文件夹失败',
        openLogsFailHint: '可以手动打开下面的目录：',
        openLogsHostHint: '若反复失败，请确认 dsh GUI 仍在运行：打开本地文件夹这一步由宿主进程完成。',
        reasonManagedStopped: '服务已停止，可以启动。',
        reasonOrphan: '上次记录的实例进程已不在（被外部终止）；启动时会补一条终止记录并重新拉起。',
        reasonConflicting: '进程在但健康探针不应答，可能仍在启动，或端口被占用。',
        reasonForeignInstance: '配置端口被另一个 DSH_HOME 的桥接实例占用（不属于本实例流水），本面板不能接管它；请先停掉那个实例，或把服务端口改成其它值。',
        runtimeExternal: '外部实例（非本 home）',
        reasonUnmanaged: '当前运行环境不可托管：请从完整的 dsh 运行时（或便携包启动脚本）打开本面板。',
        reasonNoPlugin: '服务 profile 还没安装插件：请先执行 dsh plugin --profile <profile> add <tgz 绝对路径>。',
        reasonNoCli: '无法定位 dsh CLI：请从 dsh 运行时或便携包启动脚本打开本面板。',
        reasonP1: 'P1 范围内只提供只读面板；能力服务、SDK 与托管在后续阶段接入。',
        reasonGeneric: '当前阶段尚未接入托管能力。',
        guideTitle: '首次部署',
        guideCopy: '复制命令',
        guideCopied: '已复制',
        guideTgz: '插件包',
        instancesTitle: '实例记录',
        instancesEmpty: '还没有实例记录',
        instancesHint: '按时间倒序，只增不改。',
        instancesEvent: '事件',
        instancesTime: '时间',
        instancesPid: 'PID',
        instancesPort: '端口',
        instancesVersion: '版本',
        instancesDetail: '说明',
        instancesPrev: '上一页',
        instancesNext: '下一页',
        instancesPage: '第 {page} / {total} 页',
        instancesTotal: '共 {total} 条',
        eventStarted: '已启动',
        eventStopped: '已停止',
        eventKilled: '被终止',
        eventFailed: '启动失败',
        close: '关闭',
        hostTitle: '宿主机',
        hostProfile: 'Profile',
        hostDsh: 'DSH 版本',
        hostNode: 'Node',
        hostPlatform: '平台',
        hostUnknown: '未知',
        configTitle: '入口显示',
        configPort: '服务端口',
        configPortHint: '改端口后需重启服务生效；服务运行中不可改。',
        configPortLocked: '服务运行中，停止后可改端口。',
        configPortInvalid: '端口需为 1024–65535 的整数。',
        actionSaveConfig: '保存',
        actionSaving: '保存中…',
        configSaveOk: '已保存，下次启动生效。',
        configSaveError: '保存失败',
        configSettingsTab: '在设置里显示入口',
        configSidebar: '在左侧边栏显示入口',
        configPluginsTab: '在设置-内置插件里显示入口',
        configLive: '开关即时生效，无需重载插件。',
        configPending: '配置还没就绪，稍后再试。',
        configOff: '关闭（P1 范围外）',
        configReadonly: 'P1 不提供写入入口。',
        errorTitle: '读取失败',
        retry: '重试',
        compatTitle: '兼容性',
        compatDsh: 'DSH 版本',
        compatDshValue: '^0.2.2-rc.5',
        compatNode: 'Node',
        compatNodeValue: '≥ 22',
        compatRoles: '插件形态',
        compatRolesValue: '面板（GUI）+ 服务（runtime）',
        workspacesTitle: '会话工作区',
        workspacesHint: '桥接发起的会话按业务客户端归到下面的项目；打开面板时若有未归组会话会自动同步。',
        workspacesRoot: '工作区根',
        workspacesTotal: '桥接会话',
        workspacesGrouped: '已归组',
        workspacesUngrouped: '未归组',
        workspacesEmpty: '还没有归组项目；有新会话后点「同步」。',
        workspacesSync: '同步',
        workspacesSyncing: '同步中…',
        workspacesArchive: '归档未归组',
        workspacesArchiving: '归档中…',
        workspacesSyncOk: '已归组 {attached} 个会话（新建 {created} 个项目）。',
        workspacesArchiveOk: '已归档 {archived} 个会话（跳过活跃 {skipped} 个）。',
        workspacesArchiveConfirm: '把仍未归组的桥接会话归档？归档不删除会话，活跃会话会自动跳过。',
        workspacesUnavailable: '当前 GUI profile 没有 workspaceRegistry / sessionPersistence，无法归组会话。',
        workspacesError: '会话工作区读取失败',
        workspacesSessionCount: '{count} 个会话',
        summary: '业务桥接服务面板：启动、停止并监控桥接服务',
        empty: '暂无数据',
      },
      en: {
        title: 'Biz Bridge Service',
        panel: 'Biz Bridge Service',
        tab: 'Biz Bridge Service',
        settingsTab: 'Biz Bridge Service',
        description: 'Bridge service that connects business systems to DSH (P3: start, stop and monitor from the host)',
        refresh: 'Refresh',
        refreshing: 'Loading…',
        stateTitle: 'Service state',
        stateUnmanaged: 'Unmanaged',
        stateManaged: 'Managed',
        stateUnknown: 'Unknown',
        stateStarted: 'Started',
        stateStopped: 'Stopped',
        stateOrphaned: 'Orphaned',
        stateConflicted: 'Conflicted',
        stateExternal: 'External instance',
        actionStart: 'Start',
        actionStop: 'Stop',
        actionStarting: 'Starting…',
        actionStopping: 'Stopping…',
        actionInstances: 'Instance log',
        actionOpenTest: 'Open test page',
        openTestHint: 'Start the service and wait for a healthy probe before opening the test page.',
        actionOpenAdmin: 'Open admin console',
        openAdminHint: 'Start the service and wait for a healthy probe before opening the admin console.',
        runtimeTitle: 'Runtime',
        runtimePid: 'PID',
        runtimePort: 'Port',
        runtimeUptime: 'Uptime',
        runtimeVersion: 'Version',
        runtimeHealthy: 'Healthy',
        runtimeOrigin: 'Origin',
        runtimeNone: 'Service is not running',
        healthyYes: 'ok',
        healthyNo: 'unhealthy',
        logTitle: 'Service log',
        logEmpty: 'No log yet',
        logDirLabel: 'Folder',
        actionOpenLogs: 'Open log folder',
        actionOpening: 'Opening…',
        openLogsError: 'Open failed',
        openLogsOk: 'Opened in the file manager',
        openLogsFailTitle: 'Could not open the log folder',
        openLogsFailHint: 'Open this folder manually:',
        openLogsHostHint: 'If this keeps failing, check that the dsh GUI is still running: the host process opens local folders for the panel.',
        reasonManagedStopped: 'The service is stopped and can be started.',
        reasonOrphan: 'The last recorded instance is gone (terminated from outside); starting appends a killed record and launches a new one.',
        reasonConflicting: 'The process is alive but the health probe does not answer — still starting, or the port is taken.',
        reasonForeignInstance: 'The configured port is held by a bridge instance from another DSH_HOME (it is not in this instance log), so this panel cannot supervise it. Stop that instance first, or change the service port.',
        runtimeExternal: 'External instance (not this DSH_HOME)',
        reasonUnmanaged: 'This runtime cannot be supervised; open the panel from a complete dsh runtime (or a portable bundle launcher).',
        reasonNoPlugin: 'The service profile has no dsh-biz-bridge plugin yet; install it with dsh plugin --profile <profile> add <path-to-tgz>.',
        reasonNoCli: 'Could not locate a dsh CLI; open this panel from a dsh runtime or a portable bundle launcher.',
        reasonP1: 'P1 only ships a read-only panel; capability service, SDK and supervision arrive in later phases.',
        reasonGeneric: 'Supervision is not wired yet at this stage.',
        guideTitle: 'First-time setup',
        guideCopy: 'Copy command',
        guideCopied: 'Copied',
        guideTgz: 'Plugin package',
        instancesTitle: 'Instance log',
        instancesEmpty: 'No instance records yet',
        instancesHint: 'Newest first; append-only.',
        instancesEvent: 'Event',
        instancesTime: 'Time',
        instancesPid: 'PID',
        instancesPort: 'Port',
        instancesVersion: 'Version',
        instancesDetail: 'Detail',
        instancesPrev: 'Previous',
        instancesNext: 'Next',
        instancesPage: 'Page {page} / {total}',
        instancesTotal: '{total} records',
        eventStarted: 'Started',
        eventStopped: 'Stopped',
        eventKilled: 'Killed',
        eventFailed: 'Failed',
        close: 'Close',
        hostTitle: 'Host',
        hostProfile: 'Profile',
        hostDsh: 'DSH version',
        hostNode: 'Node',
        hostPlatform: 'Platform',
        hostUnknown: 'unknown',
        configTitle: 'Entries',
        configPort: 'Service port',
        configPortHint: 'The new port takes effect on the next start; not editable while running.',
        configPortLocked: 'Service is running — stop it to change the port.',
        configPortInvalid: 'Port must be an integer between 1024 and 65535.',
        actionSaveConfig: 'Save',
        actionSaving: 'Saving…',
        configSaveOk: 'Saved; takes effect on next start.',
        configSaveError: 'Save failed',
        configSettingsTab: 'Show entry in Settings',
        configSidebar: 'Show entry in the sidebar',
        configPluginsTab: 'Show entry under Settings › Plugins',
        configLive: 'Toggles apply immediately; no plugin reload needed.',
        configPending: 'Configuration is not projected yet; retrying shortly.',
        configOff: 'off (out of P1 scope)',
        configReadonly: 'P1 exposes no write entry.',
        errorTitle: 'Failed to read',
        retry: 'Retry',
        compatTitle: 'Compatibility',
        compatDsh: 'DSH version',
        compatDshValue: '^0.2.2-rc.5',
        compatNode: 'Node',
        compatNodeValue: '≥ 22',
        compatRoles: 'Package roles',
        compatRolesValue: 'Panel (GUI) + service (runtime)',
        workspacesTitle: 'Session workspaces',
        workspacesHint: 'Bridge sessions are grouped under the projects below by business client; new sessions sync when this panel opens.',
        workspacesRoot: 'Workspace root',
        workspacesTotal: 'Bridge sessions',
        workspacesGrouped: 'Grouped',
        workspacesUngrouped: 'Ungrouped',
        workspacesEmpty: 'No grouped projects yet; click Sync after new sessions appear.',
        workspacesSync: 'Sync',
        workspacesSyncing: 'Syncing…',
        workspacesArchive: 'Archive ungrouped',
        workspacesArchiving: 'Archiving…',
        workspacesSyncOk: 'Grouped {attached} sessions ({created} projects created).',
        workspacesArchiveOk: 'Archived {archived} sessions ({skipped} active skipped).',
        workspacesArchiveConfirm: 'Archive bridge sessions that are still ungrouped? Archiving keeps the sessions; active ones are skipped.',
        workspacesUnavailable: 'This GUI profile lacks workspaceRegistry / sessionPersistence, so sessions cannot be grouped.',
        workspacesError: 'Failed to read session workspaces',
        workspacesSessionCount: '{count} sessions',
        summary: 'Biz Bridge panel: start, stop and monitor the service',
        empty: 'No data',
      },
    }

    const BORDER = '1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.25))'
    const MUTED = 'var(--dsw-alias-text-secondary, rgba(128,128,128,0.85))'
    const DANGER = 'var(--dsw-alias-text-danger, #c0392b)'

    const style = {
      page: { display: 'flex', flexDirection: 'column', gap: 12, padding: '4px 2px 16px' },
      grid: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))', gap: 12 },
      card: {
        ...{ border: BORDER, borderRadius: 10, padding: '10px 14px', background: 'var(--dsw-alias-bg-l1, transparent)' },
        display: 'flex', flexDirection: 'column', gap: 8,
      },
      cardHead: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
      cardTitle: { display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, fontWeight: 600 },
      cardBody: { display: 'flex', flexDirection: 'column', gap: 6, fontSize: 12 },
      row: { display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 12 },
      key: { color: MUTED },
      value: { fontFamily: 'var(--dsw-font-mono, ui-monospace, monospace)', fontSize: 12, wordBreak: 'break-all' },
      hint: { color: MUTED, fontSize: 11, lineHeight: 1.5 },
      mainPage: {
        display: 'flex', flexDirection: 'column', alignItems: 'center',
        boxSizing: 'border-box', height: '100%', overflowY: 'auto',
        padding: '0 clamp(24px, 4vw, 48px)',
        color: 'var(--dsw-alias-label-primary, inherit)',
      },
      mainInner: {
        display: 'flex', flexDirection: 'column', width: '100%', maxWidth: 960,
        paddingTop: 28, paddingBottom: 48,
      },
      detailSection: { display: 'flex', flexDirection: 'column', gap: 12 },
      sectionTitle: { margin: 0, fontSize: 14, lineHeight: '20px', fontWeight: 500 },
      facts: { margin: 0 },
      factRow: {
        display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 16,
        minHeight: 44, padding: '8px 2px',
        borderBottom: '0.5px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.25))',
      },
      factKey: { flex: 'none', fontSize: 13, lineHeight: '20px', color: 'var(--dsw-alias-label-secondary, rgba(128,128,128,0.85))' },
      factValue: { minWidth: 0, margin: 0, fontSize: 13, lineHeight: '20px', textAlign: 'end', overflowWrap: 'anywhere' },
      portRow: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, padding: '2px 0' },
      portActions: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', paddingTop: 2 },
      portControls: { display: 'flex', alignItems: 'center', gap: 8, flex: 'none' },
      // 端口编辑区：与状态卡的运行态行用一条分隔线隔开，避免「输入框」混在事实列表里。
      portBlock: { display: 'flex', flexDirection: 'column', gap: 6, borderTop: BORDER, paddingTop: 8, marginTop: 2 },
      portField: { width: 112, display: 'flex' },
      portInputStyle: { width: '100%', textAlign: 'center', fontVariantNumeric: 'tabular-nums' },
      hintDanger: { color: DANGER, fontSize: 11, lineHeight: 1.5 },
      // 首次部署引导：缺插件/缺 CLI 时把「怎么修」直接铺在状态卡里。
      guide: { display: 'flex', flexDirection: 'column', gap: 8, paddingTop: 8, borderTop: BORDER },
      guideTitle: { fontSize: 12, fontWeight: 600 },
      guideSteps: { margin: 0, paddingInlineStart: 18, display: 'flex', flexDirection: 'column', gap: 4 },
      guideStep: { fontSize: 11, lineHeight: 1.5, color: MUTED },
      guideCommand: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' },
      guideCode: {
        flex: '1 1 260px', minWidth: 0, padding: '6px 8px', borderRadius: 6,
        background: 'rgba(128,128,128,0.12)', fontSize: 11, lineHeight: 1.5,
        fontFamily: 'var(--dsw-font-mono, ui-monospace, monospace)',
        whiteSpace: 'pre-wrap', wordBreak: 'break-all',
      },
      flagRow: { display: 'flex', alignItems: 'center', gap: 8, padding: '4px 0' },
      flagLabel: { fontSize: 12, lineHeight: 1.5 },
      muted: { color: MUTED, fontSize: 12 },
      error: { color: DANGER, fontSize: 12, display: 'flex', alignItems: 'center', gap: 6 },
      toolbar: { display: 'flex', justifyContent: 'flex-end' },
      cardActions: { display: 'flex', alignItems: 'center', gap: 8 },
      // 终端风：固定深色底 + 浅色字，不跟随主题（日志区在浅色主题下也应该是「终端」）。
      logBox: {
        margin: 0, maxHeight: 300, overflow: 'auto', padding: '12px 14px', borderRadius: 8,
        background: '#0b0e14', color: '#c9d1d9',
        border: '1px solid rgba(255,255,255,0.08)',
        fontSize: 12, lineHeight: 1.75,
        fontFamily: 'var(--dsw-font-mono, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace)',
        whiteSpace: 'pre-wrap', wordBreak: 'break-all', tabSize: 2,
      },
      // 实例记录 Modal：宿主的 Modal 卡片固定 min(380px, 100%)，六列表格放不下，
      // 因此每条记录排成「事件 + 时间」一行、「PID · 端口 · 版本」一行，窄也读得清。
      modalBody: { display: 'flex', flexDirection: 'column', gap: 12, minWidth: 0 },
      instanceList: {
        display: 'flex', flexDirection: 'column', maxHeight: 360, overflow: 'auto',
        border: '0.5px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.25))', borderRadius: 8,
      },
      instanceRow: {
        display: 'flex', flexDirection: 'column', gap: 2, padding: '8px 12px',
        borderBottom: '0.5px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.18))',
      },
      instanceTop: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
      instanceEvent: { fontSize: 13, fontWeight: 600, lineHeight: '20px' },
      instanceTime: {
        fontSize: 12, lineHeight: '20px', fontVariantNumeric: 'tabular-nums',
        color: 'var(--dsw-alias-label-secondary, rgba(128,128,128,0.85))',
      },
      instanceMeta: {
        fontSize: 12, lineHeight: '18px', fontVariantNumeric: 'tabular-nums',
        color: 'var(--dsw-alias-label-secondary, rgba(128,128,128,0.85))',
      },
      instanceDetail: {
        fontSize: 12, lineHeight: '18px', overflowWrap: 'anywhere',
        color: 'var(--dsw-alias-label-secondary, rgba(128,128,128,0.85))',
      },
      pager: { display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 8 },
      // 会话工作区：统计一行、项目列表一个可滚动的浅边框块。
      workspaceStats: { display: 'flex', flexWrap: 'wrap', gap: 16 },
      workspaceStat: { fontSize: 12, lineHeight: '18px', fontVariantNumeric: 'tabular-nums', color: MUTED },
      workspaceList: {
        display: 'flex', flexDirection: 'column', maxHeight: 240, overflow: 'auto',
        border: '0.5px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.25))', borderRadius: 8,
      },
      workspaceRow: {
        display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12,
        padding: '8px 12px', borderBottom: '0.5px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.18))',
      },
      workspaceName: { fontSize: 12, lineHeight: '18px', overflowWrap: 'anywhere' },
      workspaceMeta: { fontSize: 12, lineHeight: '18px', fontVariantNumeric: 'tabular-nums', color: MUTED, whiteSpace: 'nowrap' },
    }

    /** Read one panel route; throws on a non-2xx answer so callers can surface it. */
    async function readJson(path) {
      const response = await fetch(new URL(path, window.location.origin), { headers: { accept: 'application/json' } })
      if (!response.ok) throw new Error(`${path} → HTTP ${response.status}`)
      return response.json()
    }

    /** Map the panel's state word onto a StateDot state. */
    function dotOf(state) {
      if (state === 'started') return 'done'
      if (state === 'orphaned' || state === 'conflicted' || state === 'external') return 'warning'
      return 'idle'
    }

    /** Human label for a service state (past tense: the state it is already in). */
    function stateTextOf(t, state) {
      if (state === 'started') return t('stateStarted')
      if (state === 'stopped') return t('stateStopped')
      if (state === 'orphaned') return t('stateOrphaned')
      if (state === 'conflicted') return t('stateConflicted')
      if (state === 'external') return t('stateExternal')
      if (state === 'unmanaged') return t('stateUnmanaged')
      return t('stateUnknown')
    }

    /** Human label for an instance-log event. */
    function eventTextOf(t, event) {
      if (event === 'started') return t('eventStarted')
      if (event === 'stopped') return t('eventStopped')
      if (event === 'killed') return t('eventKilled')
      if (event === 'failed') return t('eventFailed')
      return String(event)
    }

    /** Replace `{name}` placeholders without pulling in a formatter. */
    function formatTemplate(text, vars) {
      return String(text).replace(/\{(\w+)\}/g, (whole, key) => (vars[key] === undefined ? whole : String(vars[key])))
    }

    /** Human label for the snapshot's reason short-code. */
    function reasonTextOf(t, reason) {
      if (reason === 'healthy') return t('healthyYes')
      if (reason === 'stopped') return t('reasonManagedStopped')
      if (reason === 'stale-instance') return t('reasonOrphan')
      if (reason === 'process-alive-but-unhealthy') return t('reasonConflicting')
      if (reason === 'foreign-instance') return t('reasonForeignInstance')
      if (reason === 'no-bundle') return t('reasonUnmanaged')
      if (reason === 'no-plugin') return t('reasonNoPlugin')
      if (reason === 'no-cli') return t('reasonNoCli')
      if (reason === 'p1-scope') return t('reasonP1')
      return reason === undefined || reason === '' ? t('reasonGeneric') : String(reason)
    }

    /** 123456 ms → "2m 3s" / "1h 5m" / "42s"; null when unknown. */
    function formatUptime(ms) {
      if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return null
      const total = Math.floor(ms / 1000)
      const hours = Math.floor(total / 3600)
      const minutes = Math.floor((total % 3600) / 60)
      const seconds = total % 60
      if (hours > 0) return `${hours}h ${minutes}m`
      if (minutes > 0) return `${minutes}m ${seconds}s`
      return `${seconds}s`
    }

    /** One action URL under the panel prefix. */
    function actionUrl(action) {
      return `/bizbridge/panel/${action}`
    }

    /** One key/value line. */
    function factRow(t, label, value) {
      return h('div', { style: style.row, key: label },
        h('span', { style: style.key }, label),
        h('span', { style: style.value }, value === undefined || value === null || value === '' ? t('hostUnknown') : String(value)))
    }

    /**
     * Shared load hook: fetch both panel routes once, expose `refresh` and
     * `act(action)` (POST start/stop, then reload). `busy` holds the in-flight
     * action name so buttons can show a pending label.
     */
    function usePanelFacts() {
      const [facts, setFacts] = React.useState({ phase: 'loading', status: null, host: null, error: null, busy: null })
      const load = React.useCallback(async silent => {
        const quiet = silent === true
        if (!quiet) setFacts(current => ({ ...current, phase: 'loading', error: null }))
        else setFacts(current => ({ ...current, error: null }))
        try {
          const [status, host] = await Promise.all([readJson(STATUS_URL), readJson(HOST_URL)])
          setFacts(current => ({ ...current, phase: 'ok', status, host, error: null }))
        } catch (error) {
          setFacts(current => ({ ...current, phase: 'error', error: String(error?.message ?? error) }))
        }
      }, [])
      const act = React.useCallback(async action => {
        setFacts(current => ({ ...current, busy: action, error: null }))
        try {
          const response = await fetch(new URL(actionUrl(action), window.location.origin), {
            method: 'POST',
            headers: { accept: 'application/json' },
          })
          const body = await response.json().catch(() => null)
          if (!response.ok) {
            const detail = body && typeof body.message === 'string' && body.message !== '' ? `: ${body.message}` : ''
            throw new Error(`${action} → HTTP ${response.status}${detail}`)
          }
          await load()
        } catch (error) {
          setFacts(current => ({ ...current, phase: 'error', error: String(error?.message ?? error) }))
        } finally {
          setFacts(current => ({ ...current, busy: null }))
        }
      }, [load])
      React.useEffect(() => { load() }, [load])
      return [facts, load, act]
    }

    /**
     * First-run guide: when the runtime cannot host the service, render the
     * ordered fix (install plugin, refresh, start) plus the exact command.
     * A fresh deployment lands on this panel first, so a copy-pasteable fix
     * beats a 501 in the log.
     */
    function hostingGuide(t, hosting, copied, onCopy) {
      if (hosting === null || typeof hosting !== 'object' || hosting.available === true) return null
      const guide = hosting.guide
      if (guide === null || typeof guide !== 'object') return null
      const steps = Array.isArray(guide.steps)
        ? guide.steps.filter(step => typeof step === 'string' && step !== '')
        : []
      if (steps.length === 0) return null
      const command = typeof guide.command === 'string' && guide.command !== '' ? guide.command : null
      const tgzPath = typeof guide.tgzPath === 'string' && guide.tgzPath !== '' ? guide.tgzPath : null
      return h('div', { key: 'hosting-guide', style: style.guide },
        h('div', { style: style.guideTitle }, t('guideTitle')),
        h('ol', { style: style.guideSteps },
          steps.map((step, index) => h('li', { key: index, style: style.guideStep }, step))),
        command === null
          ? null
          : h('div', { style: style.guideCommand },
              h('code', { style: style.guideCode }, command),
              h(Button, {
                variant: 'outline',
                size: 'sm',
                onClick: () => { onCopy(command) },
              }, copied ? t('guideCopied') : t('guideCopy'))),
        tgzPath === null
          ? null
          : h('div', { style: style.hint }, t('guideTgz') + '：' + tgzPath))
    }

    /** Service state card: state, runtime facts, and the start/stop actions. */
    function StateCard({ t, facts, onRefresh, onAction, onInstances, onSaved }) {
      const status = facts.status
      const state = status?.state ?? 'unknown'
      const runtime = status?.runtime ?? null
      const actions = Array.isArray(status?.actions) ? status.actions : []
      const busy = facts.busy
      // 服务端口（service_config 表）归属服务本身，所以编辑入口放在状态卡里；
      // 运行中不可改，改完要重启服务才生效。
      const serviceConfig = status?.serviceConfig ?? {}
      const port = typeof serviceConfig.port === 'number' ? serviceConfig.port : null
      const editable = serviceConfig.editable === true
      const [draft, setDraft] = React.useState(port === null ? '' : String(port))
      const [saving, setSaving] = React.useState(false)
      const [portSaved, setPortSaved] = React.useState(false)
      const [portProblem, setPortProblem] = React.useState('')
      const [guideCopied, setGuideCopied] = React.useState(false)
      const copyGuide = React.useCallback(command => {
        const clipboard = typeof navigator === 'undefined' ? null : navigator.clipboard
        if (clipboard === null || typeof clipboard.writeText !== 'function') return
        clipboard.writeText(command).then(() => {
          setGuideCopied(true)
          window.setTimeout(() => { setGuideCopied(false) }, 2000)
        }).catch(() => {})
      }, [])
      React.useEffect(() => {
        if (port !== null) setDraft(String(port))
      }, [port])
      const submitPort = () => {
        const next = Number(draft)
        if (!Number.isInteger(next) || next < 1024 || next > 65535) {
          setPortProblem(t('configPortInvalid'))
          return
        }
        setSaving(true)
        setPortProblem('')
        setPortSaved(false)
        void fetch(new URL('/bizbridge/panel/config', window.location.origin), {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ port: next }),
        })
          .then(async res => {
            const body = await res.json().catch(() => ({}))
            if (!res.ok || body.ok !== true) {
              setPortProblem(String(body.message ?? t('configSaveError')))
              return
            }
            setPortSaved(true)
            onSaved?.()
          })
          .catch(err => { setPortProblem(String(err?.message ?? err)) })
          .finally(() => { setSaving(false) })
      }
      const runtimeRows = runtime === null
        ? [h('div', { key: 'none', style: style.hint }, t('runtimeNone'))]
        : [
            factRow(t, t('runtimePid'), runtime.pid),
            factRow(t, t('runtimePort'), runtime.port),
            factRow(t, t('runtimeOrigin'), runtime.origin),
            factRow(t, t('runtimeUptime'), formatUptime(runtime.uptimeMs)),
            factRow(t, t('runtimeVersion'), runtime.version),
            factRow(t, t('runtimeHealthy'), runtime.healthy ? t('healthyYes') : t('healthyNo')),
          ]
      const actionButtons = actions
        .filter(action => action === 'start' || action === 'stop')
        .map(action => {
          const label = action === 'start' ? t('actionStart') : t('actionStop')
          const pendingLabel = action === 'start' ? t('actionStarting') : t('actionStopping')
          return h(Button, {
            key: action,
            variant: 'outline',
            size: 'sm',
            disabled: busy !== null,
            onClick: () => { onAction(action) },
          }, busy === action ? pendingLabel : label)
        })
      const runtimeOrigin = runtime !== null && typeof runtime.origin === 'string' && runtime.origin !== ''
        ? runtime.origin
        : null
      // 测试页与管理台都挂在桥接端口上：只有服务确实在运行且健康探针通过时才可打开。
      const serviceReady = runtime !== null && runtime.healthy === true && runtimeOrigin !== null
      const hosting = status?.hosting
      const guideNode = hostingGuide(t, hosting, guideCopied, copyGuide)
      return h('section', { style: style.card },
        h('div', { style: style.cardHead },
          h('div', { style: style.cardTitle },
            h(StateDot, { state: facts.phase === 'error' ? 'error' : dotOf(state) }),
            t('stateTitle')),
          h('div', { style: style.cardActions },
            typeof onInstances === 'function'
              ? h(Button, { variant: 'outline', size: 'sm', onClick: onInstances }, t('actionInstances'))
              : null,
            actionButtons,
            h(Button, { variant: 'outline', size: 'sm', onClick: onRefresh, disabled: facts.phase === 'loading' },
              facts.phase === 'loading' ? t('refreshing') : t('refresh')))),
        h('div', { style: style.cardBody },
          h('div', { style: style.row },
            h('span', { style: style.key }, t('stateTitle')),
            h('span', { style: style.value }, stateTextOf(t, state))),
          facts.phase === 'error'
            ? h('div', { style: style.error }, h(StateDot, { state: 'error' }), facts.error)
            : h('div', { style: style.hint }, reasonTextOf(t, status?.reason))),
        h('div', { style: style.cardBody }, runtimeRows),
        status?.external !== null && status?.external !== undefined
          ? h('div', { style: style.cardBody }, factRow(
              t,
              t('runtimeExternal'),
              [
                status.external.pid === null ? null : `PID ${status.external.pid}`,
                status.external.version === null ? null : `v${status.external.version}`,
                status.external.origin,
              ].filter(part => part !== null && part !== '').join(' · '),
            ))
          : null,
        h('div', { style: style.cardBody },
          h('div', { style: style.portBlock },
            h('div', { style: style.portRow },
              h('span', { style: style.factKey }, t('configPort')),
              editable
                ? h('div', { style: style.portControls },
                    h('span', { style: style.portField },
                      h(Input, {
                        value: draft,
                        disabled: saving,
                        inputMode: 'numeric',
                        maxLength: 5,
                        'aria-label': t('configPort'),
                        style: style.portInputStyle,
                        onChange: event => { setDraft(event.target.value); setPortSaved(false); setPortProblem('') },
                      })),
                    h(Button, {
                      variant: 'outline', size: 'sm',
                      disabled: saving,
                      onClick: submitPort,
                    }, saving ? t('actionSaving') : t('actionSaveConfig')))
                : h('span', { style: style.factValue }, port === null ? '—' : String(port))),
            h('div', { style: style.portActions },
              h(Button, {
                key: 'open-test',
                variant: 'outline',
                size: 'sm',
                disabled: !serviceReady,
                title: serviceReady ? runtimeOrigin : t('openTestHint'),
                onClick: () => {
                  if (!serviceReady) return
                  window.open(new URL('/bizbridge/static/client.html', runtimeOrigin).href, '_blank', 'noopener')
                },
              }, t('actionOpenTest')),
              h(Button, {
                key: 'open-admin',
                variant: 'outline',
                size: 'sm',
                disabled: !serviceReady,
                title: serviceReady ? runtimeOrigin : t('openAdminHint'),
                onClick: () => {
                  if (!serviceReady) return
                  window.open(new URL('/bizbridge/admin', runtimeOrigin).href, '_blank', 'noopener')
                },
              }, t('actionOpenAdmin'))),
            h('div', { style: style.hint }, editable ? t('configPortHint') : t('configPortLocked')),
            portSaved ? h('div', { style: style.hint }, t('configSaveOk')) : null,
            portProblem !== '' ? h('div', { style: style.hintDanger }, portProblem) : null)),
        guideNode !== null
          ? guideNode
          : hosting !== undefined && hosting.available !== true && typeof hosting.hint === 'string' && hosting.hint !== ''
            ? h('div', { style: style.hint }, hosting.hint)
            : null)
    }

    /** 单行日志最多展示多少字符（那一行 config JSON 能到 1.5k）。 */
    const LOG_LINE_LIMIT = 260

    /**
     * Truncate one log line for display. Pure presentation: the full line is
     * still in the file; the card is a tail preview, not a log viewer.
     */
    function clipLogLine(line) {
      const text = String(line)
      return text.length <= LOG_LINE_LIMIT ? text : text.slice(0, LOG_LINE_LIMIT) + ' …'
    }

    /** Service log card: last lines of the newest runtime log file. */
    function LogCard({ t, facts }) {
      const lines = Array.isArray(facts.status?.logTail) ? facts.status.logTail : []
      const logDir = typeof facts.status?.logDir === 'string' ? facts.status.logDir : ''
      const [opening, setOpening] = React.useState(false)
      // 打开失败的详情：message 给原因，dir 让用户能手动去开（弹框里展示）。
      const [openError, setOpenError] = React.useState(null)
      const [opened, setOpened] = React.useState(false)
      // 浏览器打不开本地目录，这一步落到 Host：POST 让它用系统文件管理器 reveal。
      const openFolder = React.useCallback(async () => {
        setOpening(true)
        setOpened(false)
        setOpenError(null)
        try {
          const controller = new AbortController()
          const timeout = setTimeout(() => controller.abort(), 10000)
          let response
          try {
            response = await fetch(new URL('/bizbridge/panel/open-logs', window.location.origin), {
              method: 'POST',
              headers: { accept: 'application/json' },
              signal: controller.signal,
            })
          } finally {
            clearTimeout(timeout)
          }
          const body = await response.json().catch(() => null)
          const dir = body && typeof body.dir === 'string' ? body.dir : logDir
          if (!response.ok) {
            const detail = body && typeof body.message === 'string' && body.message !== ''
              ? body.message
              : `HTTP ${response.status}`
            setOpenError({ message: detail, dir })
            return
          }
          setOpened(true)
        } catch (error) {
          setOpenError({ message: error instanceof Error ? error.message : String(error), dir: logDir })
        } finally {
          setOpening(false)
        }
      }, [logDir])
      return h(React.Fragment, null,
        h('section', { style: style.card },
          h('div', { style: style.cardHead },
            h('div', { style: style.cardTitle }, t('logTitle')),
            // 打开日志文件夹按钮暂时屏蔽：宿主里的 explorer 调用在部分环境不生效。
            // openFolder、失败弹窗与相关文案都保留，恢复时把下面的 null 换回 Button 即可。
            null),
          h('div', { style: style.cardBody },
            logDir !== ''
              ? h('div', { style: style.hint }, `${t('logDirLabel')}：${logDir}`)
              : null,
            opened
              ? h('div', { style: style.hint }, t('openLogsOk'))
              : null,
            lines.length === 0
              ? h('div', { style: style.hint }, t('logEmpty'))
              : h('pre', { style: style.logBox }, lines.map(clipLogLine).join('\n')))),
        h(Modal, {
          open: openError !== null,
          title: t('openLogsFailTitle'),
          onClose: () => { setOpenError(null) },
          closeLabel: t('close'),
        },
          h('div', { style: style.modalBody },
            h('div', { style: style.error }, h(StateDot, { state: 'error' }), openError?.message ?? ''),
            h('div', { style: style.hint }, t('openLogsHostHint')),
            openError?.dir ? h('div', { style: style.hint }, `${t('openLogsFailHint')} ${openError.dir}`) : null)))
    }

    /** Render an ISO timestamp as a compact local date-time for the log table. */
    function formatStamp(iso) {
      const date = new Date(iso)
      if (Number.isNaN(date.getTime())) return String(iso ?? '')
      const pad = value => String(value).padStart(2, '0')
      return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
    }

    /**
     * Instance log modal: append-only start/stop/killed/failed records for the
     * managed service, newest first, one page at a time. Read-only — the log is
     * the evidence trail, so nothing here writes.
     */
    function InstancesModal({ t, open, onClose }) {
      const [page, setPage] = React.useState(1)
      const [data, setData] = React.useState(null)
      const [problem, setProblem] = React.useState(null)
      const [busy, setBusy] = React.useState(false)

      // Every reopen starts from the newest page.
      React.useEffect(() => {
        if (open) { setPage(1); setData(null); setProblem(null) }
      }, [open])

      React.useEffect(() => {
        if (!open) return undefined
        let cancelled = false
        setBusy(true)
        setProblem(null)
        fetch(new URL(`${INSTANCES_URL}?page=${page}&pageSize=${INSTANCE_PAGE_SIZE}`, window.location.origin))
          .then(response => (response.ok ? response.json() : Promise.reject(new Error(`HTTP ${response.status}`))))
          .then(json => { if (!cancelled) setData(json) })
          .catch(error => { if (!cancelled) setProblem(String(error?.message ?? error)) })
          .finally(() => { if (!cancelled) setBusy(false) })
        return () => { cancelled = true }
      }, [open, page])

      if (!open) return null
      const rows = Array.isArray(data?.rows) ? data.rows : []
      const total = Number.isFinite(data?.total) ? data.total : 0
      const pageSize = Number.isFinite(data?.pageSize) && data.pageSize > 0 ? data.pageSize : INSTANCE_PAGE_SIZE
      const pageCount = Math.max(1, Math.ceil(total / pageSize))

      const body = rows.map(row => h('div', { key: row.id, style: style.instanceRow },
        h('div', { style: style.instanceTop },
          h('span', { style: style.instanceEvent }, eventTextOf(t, row.event)),
          h('span', { style: style.instanceTime }, formatStamp(row.issuedAt))),
        h('div', { style: style.instanceMeta },
          `${t('instancesPid')} ${row.pid ?? '—'} · ${t('instancesPort')} ${row.port ?? '—'} · ${t('instancesVersion')} ${row.version ?? '—'}`),
        row.detail !== null && row.detail !== undefined && String(row.detail) !== ''
          ? h('div', { style: style.instanceDetail }, String(row.detail))
          : null))

      return h(Modal, { open, title: t('instancesTitle'), onClose, closeLabel: t('close') },
        h('div', { style: style.modalBody },
          h('div', { style: style.hint }, t('instancesHint')),
          problem !== null
            ? h('div', { style: style.error }, h(StateDot, { state: 'error' }), problem)
            : null,
          rows.length === 0
            ? h('div', { style: style.hint }, busy ? t('refreshing') : t('instancesEmpty'))
            : h('div', { style: style.instanceList }, body),
          h('div', { style: style.pager },
            h('span', { style: style.muted },
              `${formatTemplate(t('instancesPage'), { page, total: pageCount })} · ${formatTemplate(t('instancesTotal'), { total })}`),
            h(Button, {
              variant: 'outline', size: 'sm', disabled: busy || page <= 1,
              onClick: () => { setPage(current => Math.max(1, current - 1)) },
            }, t('instancesPrev')),
            h(Button, {
              variant: 'outline', size: 'sm', disabled: busy || page >= pageCount,
              onClick: () => { setPage(current => Math.min(pageCount, current + 1)) },
            }, t('instancesNext')))))
    }

    /** Host facts card. */
    function HostCard({ t, facts }) {
      const host = facts.host ?? {}
      return h('section', { style: style.card },
        h('div', { style: style.cardHead }, h('div', { style: style.cardTitle }, t('hostTitle'))),
        h('div', { style: style.cardBody },
          factRow(t, t('hostProfile'), host.profile),
          factRow(t, t('hostDsh'), host.dshVersion ?? t('hostUnknown')),
          factRow(t, t('hostNode'), host.nodeVersion),
          factRow(t, t('hostPlatform'), host.platform)))
    }

    /**
     * One entry switch. Controlled by the caller; `disabled` while the host has
     * not projected the config schema yet (there is nothing to write to).
     */
    function FlagRow(props) {
      return h('div', { style: style.flagRow },
        h(Switch, {
          checked: props.checked === true,
          disabled: props.disabled === true,
          label: props.label,
          onChange: next => { props.onChange(next) },
        }),
        h('span', { style: style.flagLabel }, props.label))
    }

    /** Entry card: which surfaces show the panel entry. Toggles apply live. */
    function ConfigCard(props) {
      const t = props.t
      const form = props.getForm?.()
      const value = form?.getSnapshot?.()?.value
      const ready = value !== undefined
      const ui = value?.ui ?? {}
      const save = (key, next) => {
        const target = props.getForm?.()
        if (target?.mutate === undefined) return
        void target.mutate([{ op: 'set', path: ['ui', key], value: next }])
      }
      return h('section', { style: style.card },
        h('div', { style: style.cardHead }, h('div', { style: style.cardTitle }, t('configTitle'))),
        h('div', { style: style.cardBody },
          h(FlagRow, { label: t('configSidebar'), checked: ui.showSidebarEntry !== false, disabled: !ready, onChange: next => save('showSidebarEntry', next) }),
          h(FlagRow, { label: t('configPluginsTab'), checked: ui.showPluginsTab === true, disabled: !ready, onChange: next => save('showPluginsTab', next) }),
          h(FlagRow, { label: t('configSettingsTab'), checked: ui.showSettingsTab === true, disabled: !ready, onChange: next => save('showSettingsTab', next) }),
          h('div', { style: style.hint }, ready ? t('configLive') : t('configPending'))))
    }

    /**
     * The read-only status body shared by every entry. `getForm` is optional: the
     * sidebar page has one, the plugin detail view has one too, but a profile
     * without config forms simply renders the facts and disables the switches.
     */
    /** 自动刷新间隔（ms）。日志尾部随状态快照一起返回，3s 够「近似实时」。 */
    /**
     * 「会话工作区」数据：GET 归组视图，POST sync / archive。
     * 进入面板时若还有未归组会话，静默同步一次（create + attach 都是幂等的）。
     */
    function useWorkspaces() {
      const [state, setState] = React.useState({ phase: 'loading', view: null, error: '', busy: '', lastResult: null })
      const alive = React.useRef(true)
      React.useEffect(() => () => { alive.current = false }, [])
      const load = React.useCallback(async silent => {
        if (!silent) setState(prev => ({ ...prev, phase: prev.view === null ? 'loading' : prev.phase }))
        try {
          const body = await readJson(WORKSPACES_URL)
          const view = body?.view ?? body
          if (!alive.current) return null
          setState(prev => ({ ...prev, phase: 'ready', view, error: '' }))
          return view
        } catch (error) {
          if (alive.current) {
            setState(prev => ({ ...prev, phase: 'error', error: error instanceof Error ? error.message : String(error) }))
          }
          return null
        }
      }, [])
      const run = React.useCallback(async kind => {
        setState(prev => ({ ...prev, busy: kind, error: '' }))
        try {
          const url = kind === 'sync' ? WORKSPACES_SYNC_URL : WORKSPACES_ARCHIVE_URL
          const response = await fetch(new URL(url, window.location.origin), {
            method: 'POST',
            headers: { accept: 'application/json' },
          })
          const body = await response.json().catch(() => ({}))
          if (!response.ok || body.ok !== true) {
            throw new Error(String(body?.error?.message ?? body?.message ?? `HTTP ${response.status}`))
          }
          if (!alive.current) return null
          setState(prev => ({ ...prev, busy: '', lastResult: { kind, result: body.result } }))
          await load(true)
          return body.result
        } catch (error) {
          if (alive.current) {
            setState(prev => ({ ...prev, busy: '', error: error instanceof Error ? error.message : String(error) }))
          }
          return null
        }
      }, [load])
      const auto = React.useRef(false)
      React.useEffect(() => {
        let cancelled = false
        void (async () => {
          const view = await load()
          if (cancelled || view === null || auto.current) return
          if (view.available !== true || view.sessions.ungrouped === 0) return
          auto.current = true
          await run('sync')
        })()
        return () => { cancelled = true }
      }, [load, run])
      return [state, run]
    }

    /** 「会话工作区」卡片：统计、项目列表与同步 / 归档。 */
    function WorkspacesCard(props) {
      const t = props.t ?? (key => key)
      const [state, run] = useWorkspaces()
      const view = state.view
      const available = view !== null && view.available === true
      const busy = state.busy
      const ungrouped = view === null ? 0 : view.sessions.ungrouped
      const lastResult = state.lastResult
      let notice = ''
      if (lastResult !== null) {
        if (lastResult.kind === 'sync') {
          const created = Array.isArray(lastResult.result.created) ? lastResult.result.created.length : 0
          notice = formatTemplate(t('workspacesSyncOk'), { attached: lastResult.result.attached, created })
        } else {
          notice = formatTemplate(t('workspacesArchiveOk'), {
            archived: lastResult.result.archived,
            skipped: lastResult.result.skippedActive,
          })
        }
      }
      const archiveNow = () => {
        if (!window.confirm(t('workspacesArchiveConfirm'))) return
        void run('archive')
      }
      let body = null
      if (state.phase === 'loading' && view === null) {
        body = h('div', { style: style.hint }, t('refreshing'))
      } else if (state.phase === 'error' && !available) {
        body = h('div', { style: style.error }, h(StateDot, { state: 'error' }), `${t('workspacesError')}: ${state.error}`)
      } else if (!available) {
        body = h('div', { style: style.hint }, t('workspacesUnavailable'))
      } else {
        body = h(React.Fragment, null,
          h('div', { style: style.hint }, t('workspacesHint')),
          h('div', { style: style.hint }, `${t('workspacesRoot')}：${view.root}`),
          h('div', { style: style.workspaceStats },
            h('span', { style: style.workspaceStat }, `${t('workspacesTotal')} ${view.sessions.total}`),
            h('span', { style: style.workspaceStat }, `${t('workspacesGrouped')} ${view.sessions.grouped}`),
            h('span', { style: style.workspaceStat }, `${t('workspacesUngrouped')} ${view.sessions.ungrouped}`)),
          view.workspaces.length === 0
            ? h('div', { style: style.hint }, t('workspacesEmpty'))
            : h('div', { style: style.workspaceList },
                view.workspaces.map(workspace => h('div', { key: workspace.id, style: style.workspaceRow },
                  h('span', { style: style.workspaceName }, workspace.title || workspace.path),
                  h('span', { style: style.workspaceMeta },
                    formatTemplate(t('workspacesSessionCount'), { count: workspace.sessionCount }))))),
          notice !== '' ? h('div', { style: style.hint }, notice) : null,
          state.error !== '' ? h('div', { style: style.error }, state.error) : null)
      }
      return h('section', { style: style.card },
        h('div', { style: style.cardHead },
          h('div', { style: style.cardTitle }, t('workspacesTitle')),
          h('div', { style: style.cardActions },
            h(Button, {
              variant: 'outline', size: 'sm',
              disabled: !available || busy !== '' || state.phase === 'loading',
              onClick: () => { void run('sync') },
            }, busy === 'sync' ? t('workspacesSyncing') : t('workspacesSync')),
            h(Button, {
              variant: 'outline', size: 'sm',
              disabled: !available || busy !== '' || ungrouped === 0,
              onClick: archiveNow,
            }, busy === 'archive' ? t('workspacesArchiving') : t('workspacesArchive')))),
        h('div', { style: style.cardBody }, body))
    }

    const AUTO_REFRESH_MS = 3000

    function PanelBody(props) {
      const t = props.t ?? (key => key)
      const [facts, load, act] = usePanelFacts()
      const [instancesOpen, setInstancesOpen] = React.useState(false)
      const refresh = React.useCallback(() => { load() }, [load])
      // 自动刷新：页面可见时每 3s 静默拉一次状态快照（含日志尾部），
      // 切到后台就停 —— 不给宿主和其它页面添无谓的轮询。
      React.useEffect(() => {
        let timer = null
        const stop = () => {
          if (timer !== null) { clearInterval(timer); timer = null }
        }
        const start = () => {
          stop()
          if (document.visibilityState === 'visible') {
            timer = setInterval(() => { load(true) }, AUTO_REFRESH_MS)
          }
        }
        start()
        document.addEventListener('visibilitychange', start)
        return () => { stop(); document.removeEventListener('visibilitychange', start) }
      }, [load])
      // 版式（与宿主插件详情页一致）：先两张事实卡（宿主机 / 入口显示），
      // 再「服务状态」操作卡（含服务端口编辑），最后是「服务日志」。
      return h('div', { style: style.page },
        h('div', { style: style.toolbar }, h('span', { style: style.muted }, t('description'))),
        h('div', { style: style.grid },
          h(HostCard, { t, facts }),
          h(ConfigCard, { t, facts, getForm: props.getForm })),
        h(StateCard, {
          t, facts,
          onRefresh: refresh,
          onAction: act,
          onInstances: () => { setInstancesOpen(true) },
          onSaved: () => { load(true) },
        }),
        h(WorkspacesCard, { t }),
        h(LogCard, { t, facts }),
        h(InstancesModal, {
          t,
          open: instancesOpen,
          onClose: () => { setInstancesOpen(false) },
        }))
    }

    /** The sidebar's panel page (`main` slot, key = PANEL_ID). */
    /**
     * The sidebar's full page. Mirrors the host's own main panels: a centred
     * column capped at 960px with the same clamp(24px, 4vw, 48px) inline inset
     * (see ui-plugin-manager's PluginManagerPage.module.css `.page`).
     */
    function PanelPage(props) {
      return h('div', { style: style.mainPage },
        h('div', { style: style.mainInner },
          h(PanelBody, { t: props.t, getForm: props.getForm })))
    }

    /** The plugin detail page's config view (summary and page share the body). */
    function BundleConfig(props) {
      const t = props.t ?? (key => key)
      if (props.view !== 'page') return h('span', { style: style.muted }, t('summary'))
      return h(PanelBody, { t, getForm: props.getForm })
    }

    /** Sidebar glyph: two linked nodes — the bridge between business systems and DSH. */
    function BridgeIcon(props) {
      const size = props.size ?? 18
      return h('svg', {
        width: size,
        height: size,
        viewBox: '0 0 24 24',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.6,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': true,
      },
        h('circle', { cx: 6.5, cy: 12, r: 2.5 }),
        h('circle', { cx: 17.5, cy: 12, r: 2.5 }),
        h('path', { d: 'M9 12h6' }))
    }

    /** The Settings → Plugins tab body (mounted only when ui.showPluginsTab is on). */
    function PluginsTabPage(props) {
      return h(PanelBody, { t: props.t, getForm: props.getForm })
    }

    /** The Settings navigation row body (mounted only when ui.showSettingsTab is on). */
    function SettingsSection(props) {
      return h(PanelBody, { t: props.t, getForm: props.getForm })
    }

    /**
     * Compatibility facts in the plugin detail page. Rendered with the same
     * <section>/<h4>/<dl> structure as the host's own "Source" section so the
     * lower half of the detail page keeps one visual rhythm.
     */
    function CompatibilitySection(props) {
      const t = props.t ?? (key => key)
      return h('section', { style: style.detailSection },
        h('h4', { style: style.sectionTitle }, t('compatTitle')),
        h('dl', { style: style.facts },
          h('div', { style: style.factRow },
            h('dt', { style: style.factKey }, t('compatDsh')),
            h('dd', { style: style.factValue }, t('compatDshValue'))),
          h('div', { style: style.factRow },
            h('dt', { style: style.factKey }, t('compatNode')),
            h('dd', { style: style.factValue }, t('compatNodeValue'))),
          h('div', { style: style.factRow },
            h('dt', { style: style.factKey }, t('compatRoles')),
            h('dd', { style: style.factValue }, t('compatRolesValue')))))
    }

    /**
     * The client-side dependency set. `slots` is the only hard requirement; the
     * rest are optional so a profile without config forms still renders state.
     */
    const inject = ['slots', 'locale', 'configForms']

    /**
     * Read the `ui.*` entry switches from the host's config form. The form can be
     * absent or still unprojected for a while after boot, so callers treat
     * `ready === false` as "keep the default" (sidebar on, tabs off).
     */
    function createFlags(ctx) {
      let ready = false
      let values = { sidebar: true, pluginsTab: false, settingsTab: false }
      const forms = NAMESPACES
        .map(namespace => ctx.configForms?.get?.(namespace))
        .filter(form => form !== undefined)
      const live = () => {
        for (const form of forms) {
          const snapshot = form.getSnapshot?.()
          if (snapshot !== undefined && snapshot.value !== undefined) return { form, value: snapshot.value }
        }
        return undefined
      }
      const read = () => {
        const current = live()
        if (current === undefined) return false
        const ui = current.value.ui ?? {}
        values = {
          sidebar: ui.showSidebarEntry !== false,
          pluginsTab: ui.showPluginsTab === true,
          settingsTab: ui.showSettingsTab === true,
        }
        ready = true
        return true
      }
      return {
        get ready() { return ready },
        want(kind) {
          if (kind === 'sidebar') return ready === true ? values.sidebar : true
          return ready === true && (kind === 'pluginsTab' ? values.pluginsTab : values.settingsTab)
        },
        read,
        form: () => live()?.form,
      }
    }

    /**
     * Keep one entry mounted only while its switch is on. `register` runs once
     * per mounting and must return the slot disposer; the poll below re-reads
     * the form so a toggle in the plugin settings page takes effect without a
     * reload (150ms is the interval the reference implementation uses).
     */
    function mountByFlag(flags, kind, register) {
      let dispose = null
      const sync = () => {
        flags.read()
        const want = flags.want(kind)
        if (want === true && dispose === null) {
          dispose = register()
        } else if (want === false && dispose !== null) {
          const off = dispose
          dispose = null
          off()
        }
      }
      sync()
      const timer = setInterval(sync, 150)
      return () => {
        clearInterval(timer)
        if (dispose !== null) {
          const off = dispose
          dispose = null
          off()
        }
      }
    }

    function apply(ctx) {
      let t = key => key
      if (ctx.locale !== undefined) {
        ctx.effect(() => ctx.locale.register(NS, LOCALE))
        t = ctx.locale.bind(NS)
      }
      const flags = createFlags(ctx)
      const pageFace = () => ({ t, getForm: () => flags.form() })

      // Entry #1: a panel row in the left sidebar + its `main` page.
      ctx.effect(() => mountByFlag(flags, 'sidebar', () => {
        const page = ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main',
          key: PANEL_ID,
          locale: NS,
          inject: pageFace,
        }, PanelPage))
        const row = ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist',
          id: PANEL_ID,
          order: PANEL_ORDER,
          locale: NS,
          label: () => t('panel'),
        }, BridgeIcon))
        return () => {
          if (page !== undefined) page()
          if (row !== undefined) row()
        }
      }))

      // Entry #2: a tab inside Settings → Plugins (`ui.showPluginsTab`, default off).
      // Not `plugins.tab`: that strip belongs to the host's own discover tab.
      ctx.effect(() => mountByFlag(flags, 'pluginsTab', () => ctx.slots.inject('settings.plugins.tab', () => ctx.slots.register({
        name: 'settings.plugins.tab',
        id: PANEL_ID,
        order: PANEL_ORDER,
        locale: NS,
        label: () => t('tab'),
        inject: pageFace,
      }, PluginsTabPage))))

      // Entry #3: a row in the Settings dialog's navigation (`ui.showSettingsTab`).
      ctx.effect(() => mountByFlag(flags, 'settingsTab', () => ctx.slots.inject('settings.section', () => ctx.slots.register({
        name: 'settings.section',
        id: PANEL_ID,
        order: PANEL_ORDER,
        locale: NS,
        label: () => t('settingsTab'),
        inject: pageFace,
      }, SettingsSection))))

      // The plugin's own config/detail surfaces are not switchable.
      ctx.effect(() => ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
        name: 'plugins.bundle.config',
        key: PACKAGE,
        inject: pageFace,
      }, BundleConfig)))
      ctx.effect(() => ctx.slots.inject('plugins.detail.section', () => ctx.slots.register({
        name: 'plugins.detail.section',
        id: 'compatibility',
        order: 100,
        inject: () => ({ t }),
      }, CompatibilitySection)))

      // Flags bootstrap: poll until the form is projected, then subscribe so a
      // toggle re-syncs the mount timers immediately.
      ctx.effect(() => {
        let unsubscribe
        const start = () => {
          if (flags.ready === true) return
          if (flags.read() === false) return
          const form = flags.form()
          if (form?.subscribe !== undefined) {
            unsubscribe = form.subscribe(() => { flags.read() })
          }
        }
        start()
        const timer = setInterval(start, 150)
        return () => {
          clearInterval(timer)
          if (unsubscribe !== undefined) unsubscribe()
        }
      })
    }

    exports.apply = apply
    exports.inject = inject
    return module.exports
  },
})
