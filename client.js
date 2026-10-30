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
    const { Button, StateDot, Switch } = require('@deepseek-ai/dsh-client-ui-primitives')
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
        tab: '业务桥接服务',
        settingsTab: '业务桥接服务',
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
        compatDshValue: '^0.2.1-rc.3',
        compatNode: 'Node',
        compatNodeValue: '≥ 22',
        compatRoles: '插件形态',
        compatRolesValue: '面板（GUI）+ 服务（runtime）',
        summary: '业务桥接服务面板：只读状态',
        empty: '暂无数据',
      },
      en: {
        title: 'Biz Bridge Service',
        panel: 'Biz Bridge Service',
        tab: 'Biz Bridge Service',
        settingsTab: 'Biz Bridge Service',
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
        compatDshValue: '^0.2.1-rc.3',
        compatNode: 'Node',
        compatNodeValue: '≥ 22',
        compatRoles: 'Package roles',
        compatRolesValue: 'Panel (GUI) + service (runtime)',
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
      flagRow: { display: 'flex', alignItems: 'center', gap: 8, padding: '4px 0' },
      flagLabel: { fontSize: 12, lineHeight: 1.5 },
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

    /** Configuration card: read-only facts plus the three entry switches. */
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
          factRow(t, t('configProfile'), props.facts.status?.serviceProfile),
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
    function PanelBody(props) {
      const t = props.t ?? (key => key)
      const [facts, refresh] = usePanelFacts()
      const [, setTick] = React.useState(0)
      React.useEffect(() => {
        const timer = setInterval(() => setTick(value => value + 1), 500)
        return () => clearInterval(timer)
      }, [])
      return h('div', { style: style.page },
        h('div', { style: style.toolbar }, h('span', { style: style.muted }, t('description'))),
        h(StateCard, { t, facts, onRefresh: refresh }),
        h('div', { style: style.grid },
          h(HostCard, { t, facts }),
          h(ServiceCard, { t, facts }),
          h(ConfigCard, { t, facts, getForm: props.getForm })))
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
