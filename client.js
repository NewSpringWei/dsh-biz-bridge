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
 * - `plugins.bundle.config` renders the same panel inside the plugin detail
 *   page, so the package stays self-describing;
 * - `plugins.detail.section` adds a short compatibility note.
 *
 * No top-level `plugins.tab` is registered on purpose: the Plugins page already
 * lists this package under the installed plugins, and a tab there would take
 * over the slot the host reserves for its own discovery tab.
 */
window.__ModuleLoader__.load({
  id: 'dsh-biz-bridge',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports

    const React = require('react')
    const { Button, StateDot } = require('@deepseek-ai/dsh-client-ui-primitives')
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

    /** Simplified Chinese and English copy. */
    const LOCALE = {
      zh: {
        title: '业务桥接服务',
        panel: '业务桥接服务',
        description: '把业务系统接到 DSH 的桥接服务（P1：只读状态面板）',
        refresh: '刷新',
        refreshing: '读取中…',
        stateTitle: '服务状态',
        stateUnmanaged: '未托管',
        stateManaged: '已托管',
        stateUnknown: '未知',
        reasonP1: 'P1 范围内只提供只读面板；能力服务、SDK 与托管在后续阶段接入。',
        reasonGeneric: '当前阶段尚未接入托管能力。',
        hostTitle: '宿主机',
        hostProfile: 'Profile',
        hostDsh: 'DSH 版本',
        hostNode: 'Node',
        hostPlatform: '平台',
        hostUnknown: '未知',
        serviceTitle: '服务 Profile',
        serviceProfile: 'Profile 名',
        serviceHint: '后续阶段的服务进程运行在独立 profile 中，可由宿主启动/停止并监控状态。',
        configTitle: '配置',
        configProfile: '服务 Profile',
        configSettingsTab: '在设置里显示入口',
        configOff: '关闭（P1 范围外）',
        configReadonly: 'P1 不提供写入入口。',
        errorTitle: '读取失败',
        retry: '重试',
        compatTitle: '兼容性',
        compatBody: '本插件与 DSH 0.2.1-rc.3 兼容；面板只读，不启动进程。',
        summary: '业务桥接服务面板：只读状态',
        empty: '暂无数据',
      },
      en: {
        title: 'Biz Bridge Service',
        panel: 'Biz Bridge Service',
        description: 'Bridge service that connects business systems to DSH (P1: read-only panel)',
        refresh: 'Refresh',
        refreshing: 'Loading…',
        stateTitle: 'Service state',
        stateUnmanaged: 'Unmanaged',
        stateManaged: 'Managed',
        stateUnknown: 'Unknown',
        reasonP1: 'P1 only ships a read-only panel; capability service, SDK and supervision arrive in later phases.',
        reasonGeneric: 'Supervision is not wired yet at this stage.',
        hostTitle: 'Host',
        hostProfile: 'Profile',
        hostDsh: 'DSH version',
        hostNode: 'Node',
        hostPlatform: 'Platform',
        hostUnknown: 'unknown',
        serviceTitle: 'Service profile',
        serviceProfile: 'Profile name',
        serviceHint: 'Later phases run the service in its own profile so the host can start, stop and monitor it.',
        configTitle: 'Configuration',
        configProfile: 'Service profile',
        configSettingsTab: 'Show entry in Settings',
        configOff: 'off (out of P1 scope)',
        configReadonly: 'P1 exposes no write entry.',
        errorTitle: 'Failed to read',
        retry: 'Retry',
        compatTitle: 'Compatibility',
        compatBody: 'Compatible with DSH 0.2.1-rc.3; the panel is read-only and starts no process.',
        summary: 'Biz Bridge panel: read-only state',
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
      muted: { color: MUTED, fontSize: 12 },
      error: { color: DANGER, fontSize: 12, display: 'flex', alignItems: 'center', gap: 6 },
      toolbar: { display: 'flex', justifyContent: 'flex-end' },
    }

    /** Read one panel route; throws on a non-2xx answer so callers can surface it. */
    async function readJson(path) {
      const response = await fetch(new URL(path, window.location.origin), { headers: { accept: 'application/json' } })
      if (!response.ok) throw new Error(`${path} → HTTP ${response.status}`)
      return response.json()
    }

    /** Map the panel's state word onto a StateDot state. */
    function dotOf(state) {
      if (state === 'managed') return 'done'
      if (state === 'unmanaged') return 'idle'
      return 'warning'
    }

    /** One key/value line. */
    function factRow(t, label, value) {
      return h('div', { style: style.row, key: label },
        h('span', { style: style.key }, label),
        h('span', { style: style.value }, value === undefined || value === null || value === '' ? t('hostUnknown') : String(value)))
    }

    /** Shared load hook: fetch both panel routes once and expose a refresh. */
    function usePanelFacts() {
      const [facts, setFacts] = React.useState({ phase: 'loading', status: null, host: null, error: null })
      const load = React.useCallback(async () => {
        setFacts(current => ({ ...current, phase: 'loading', error: null }))
        try {
          const [status, host] = await Promise.all([readJson(STATUS_URL), readJson(HOST_URL)])
          setFacts({ phase: 'ok', status, host, error: null })
        } catch (error) {
          setFacts({ phase: 'error', status: null, host: null, error: String(error?.message ?? error) })
        }
      }, [])
      React.useEffect(() => { load() }, [load])
      return [facts, load]
    }

    /** Service state card: the one thing P1 actually reports. */
    function StateCard({ t, facts, onRefresh }) {
      const status = facts.status
      const state = status?.state ?? 'unknown'
      const stateText = state === 'managed' ? t('stateManaged') : state === 'unmanaged' ? t('stateUnmanaged') : t('stateUnknown')
      const reason = status?.reason === 'p1-scope' ? t('reasonP1') : status?.reason === undefined ? t('reasonGeneric') : status.reason
      return h('section', { style: style.card },
        h('div', { style: style.cardHead },
          h('div', { style: style.cardTitle },
            h(StateDot, { state: facts.phase === 'error' ? 'error' : dotOf(state) }),
            t('stateTitle')),
          h(Button, { variant: 'outline', size: 'sm', onClick: onRefresh, disabled: facts.phase === 'loading' },
            facts.phase === 'loading' ? t('refreshing') : t('refresh'))),
        h('div', { style: style.cardBody },
          h('div', { style: style.row },
            h('span', { style: style.key }, t('stateTitle')),
            h('span', { style: style.value }, stateText)),
          facts.phase === 'error'
            ? h('div', { style: style.error }, h(StateDot, { state: 'error' }), facts.error)
            : h('div', { style: style.hint }, reason)))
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

    /** Service profile card: what the runtime role would run as. */
    function ServiceCard({ t, facts }) {
      const profile = facts.status?.serviceProfile
      return h('section', { style: style.card },
        h('div', { style: style.cardHead }, h('div', { style: style.cardTitle }, t('serviceTitle'))),
        h('div', { style: style.cardBody },
          factRow(t, t('serviceProfile'), profile),
          h('div', { style: style.hint }, t('serviceHint'))))
    }

    /** P1 has no write surface; this card states it plainly. */
    function ConfigCard({ t, facts }) {
      return h('section', { style: style.card },
        h('div', { style: style.cardHead }, h('div', { style: style.cardTitle }, t('configTitle'))),
        h('div', { style: style.cardBody },
          factRow(t, t('configProfile'), facts.status?.serviceProfile),
          factRow(t, t('configSettingsTab'), t('configOff')),
          h('div', { style: style.hint }, t('configReadonly'))))
    }

    /** The read-only panel body shared by the sidebar page and the plugin detail view. */
    function PanelBody(props) {
      const t = props.t ?? (key => key)
      const [facts, refresh] = usePanelFacts()
      return h('div', { style: style.page },
        h('div', { style: style.toolbar }, h('span', { style: style.muted }, t('description'))),
        h(StateCard, { t, facts, onRefresh: refresh }),
        h('div', { style: style.grid },
          h(HostCard, { t, facts }),
          h(ServiceCard, { t, facts }),
          h(ConfigCard, { t, facts })))
    }

    /** The sidebar's panel page (`main` slot, key = PANEL_ID). */
    function PanelPage(props) {
      return h(PanelBody, { t: props.t })
    }

    /** The plugin detail page's config view (summary and page share the body). */
    function BundleConfig(props) {
      const t = props.t ?? (key => key)
      if (props.view !== 'page') return h('span', { style: style.muted }, t('summary'))
      return h(PanelBody, { t })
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

    /** A short compatibility note shown in the plugin detail page. */
    function CompatibilitySection(props) {
      const t = props.t ?? (key => key)
      return h('section', { style: style.card },
        h('div', { style: style.cardHead }, h('div', { style: style.cardTitle }, t('compatTitle'))),
        h('div', { style: style.cardBody }, h('div', { style: style.hint }, t('compatBody'))))
    }

    /**
     * The client-side dependency set. `slots` is the only hard requirement; the
     * rest are optional so a profile without config forms still renders state.
     */
    const inject = ['slots', 'locale', 'configForms']

    function apply(ctx) {
      let t = key => key
      if (ctx.locale !== undefined) {
        ctx.effect(() => ctx.locale.register(NS, LOCALE))
        t = ctx.locale.bind(NS)
      }
      const pageFace = () => ({ t })
      ctx.effect(() => ctx.slots.inject('main', () => ctx.slots.register({
        name: 'main',
        key: PANEL_ID,
        locale: NS,
        inject: pageFace,
      }, PanelPage)))
      ctx.effect(() => ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
        name: 'sidebar.panellist',
        id: PANEL_ID,
        order: PANEL_ORDER,
        locale: NS,
        label: () => t('panel'),
      }, BridgeIcon)))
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
    }

    exports.apply = apply
    exports.inject = inject
    return module.exports
  },
})
