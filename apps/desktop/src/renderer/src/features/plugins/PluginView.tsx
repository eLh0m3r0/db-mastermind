import { useEffect, useRef, useState } from 'react'
import { Puzzle } from 'lucide-react'
import { pluginFrameName, type PluginCallAnswer, type PluginInstruction, type PluginTabOpened } from '@shared/api'
import { EmptyState } from '@/components/ui/EmptyState'
import { Button } from '@/components/ui/Button'
import { api } from '@/lib/api'
import { useT } from '@/lib/i18n'
import { runForwardedKey } from '@/lib/keymap'
import { errorMessage } from '@/lib/utils'
import { useConnections } from '@/store/connections'
import { useSettings } from '@/store/settings'
import { askAi, toast, useUi } from '@/store/ui'
import { useWorkspace, type PluginTab } from '@/store/workspace'
import { openPluginView, usePlugins } from './plugins'

const REASONS: Record<Extract<PluginTabOpened, { ok: false }>['reason'], string> = {
  'not-installed': 'This plugin is not installed any more.',
  disabled: 'This plugin is turned off. Turn it on in Settings → Plugins.',
  policy: 'This plugin is turned off by your organization.',
  broken: 'This plugin’s files could not be read. Settings → Plugins says why.',
  'no-view': 'This plugin has no such view any more.',
  'no-connection': 'The connection of this tab was deleted.',
}

function look() {
  const root = document.documentElement
  return { theme: root.classList.contains('dark') ? ('dark' as const) : ('light' as const), highContrast: root.classList.contains('high-contrast') }
}

/**
 * A plugin's view: its frame (sandboxed, opaque origin) and the relay between it and main. The page adds nothing to a
 * call: it passes `{ method, args }` with its own tab id, and only acts on what main answers.
 */
/** How long a loaded page has to answer the handshake before the tab says it left its page. */
const HANDSHAKE_MS = 3000

export function PluginView({ tab, visible, focused }: { tab: PluginTab; visible: boolean; focused: boolean }) {
  const tr = useT()
  const version = usePlugins((s) => s.version)
  const status = useConnections((s) => s.runtime[tab.connectionId]?.status)
  const language = useSettings((s) => s.settings?.language)
  const [opened, setOpened] = useState<PluginTabOpened>()
  const [frameKey, setFrameKey] = useState(0)
  // The frame loaded a page that never answered: the request wall stopped it leaving (Chromium's error page), or
  // its own page never loaded the SDK.
  const [left, setLeft] = useState<false | 'left' | 'no-sdk'>(false)
  const frame = useRef<HTMLIFrameElement>(null)
  const handshake = useRef<ReturnType<typeof setTimeout>>(undefined)
  // Only the tab in front (shown and active) may touch the clipboard, open tabs or dialogs: main keeps this per tab.
  const inFront = visible && focused
  const inFrontRef = useRef(inFront)
  inFrontRef.current = inFront
  const port = useRef<MessagePort>(undefined)
  const tabRef = useRef(tab)
  tabRef.current = tab

  // Register the tab with main (again after an install, a reload of the plugin or once connected: matches change).
  const connected = status === 'connected'
  // (Not while connecting: the frame would load twice, once without the tables its `when` matched.)
  const settled = status !== undefined && status !== 'connecting'
  useEffect(() => {
    if (!settled) return
    let live = true
    const current = tabRef.current
    void api
      .pluginOpenTab({ tabId: current.id, pluginId: current.pluginId, viewId: current.viewId, connectionId: current.connectionId, target: current.target, payload: current.payload, state: current.state, visible: inFrontRef.current })
      .then(
        (r) => {
          if (!live) return
          setOpened(r)
          setLeft(false)
          setFrameKey((k) => k + 1)
        },
        (err: unknown) => live && setOpened({ ok: false, reason: 'broken', message: errorMessage(err) }),
      )
    return () => {
      live = false
    }
  }, [tab.id, tab.pluginId, tab.viewId, tab.connectionId, version, connected, settled])

  useEffect(() => () => void api.pluginCloseTab(tab.id).catch(() => {}), [tab.id])
  useEffect(() => void api.pluginTabVisible(tab.id, inFront).catch(() => {}), [tab.id, inFront, opened])

  // The active tab's frame gets the keyboard, as other tabs focus their main control.
  useEffect(() => {
    if (inFront && opened?.ok && !left) frame.current?.focus()
  }, [inFront, opened, left, frameKey])
  // A click into the frame of the other pane makes its tab the active one (the click itself stays in the frame).
  useEffect(() => {
    const onBlur = () =>
      setTimeout(() => {
        if (frame.current && document.activeElement === frame.current && useWorkspace.getState().activeTabId !== tabRef.current.id) useWorkspace.getState().activate(tabRef.current.id)
      })
    window.addEventListener('blur', onBlur)
    return () => window.removeEventListener('blur', onBlur)
  }, [])
  useEffect(() => () => clearTimeout(handshake.current), [])

  const send = (message: unknown) => port.current?.postMessage(message)

  // Events: the theme (the page's own classes), the language, whether the tab is in front, the connection.
  useEffect(() => {
    let last = JSON.stringify(look())
    const observer = new MutationObserver(() => {
      const now = look()
      if (JSON.stringify(now) === last) return
      last = JSON.stringify(now)
      send({ type: 'event', event: 'theme', value: now })
    })
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] })
    return () => observer.disconnect()
  }, [])
  useEffect(() => send({ type: 'event', event: 'visibility', value: { visible } }), [visible])
  useEffect(() => send({ type: 'event', event: 'language', value: language ?? 'en' }), [language])
  useEffect(() => send({ type: 'event', event: 'connection', value: { connected } }), [connected])

  const apply = (instruction: PluginInstruction) => {
    const ws = useWorkspace.getState()
    const current = tabRef.current
    switch (instruction.kind) {
      case 'title':
        ws.update(current.id, { title: instruction.title })
        break
      case 'toast':
        toast({ kind: instruction.toastKind, message: instruction.message, detail: usePlugins.getState().listing?.plugins.find((p) => p.id === current.pluginId)?.name })
        break
      case 'openQuery':
        ws.newQuery(current.connectionId, instruction.sql, instruction.title)
        break
      case 'openTable':
        ws.open({ kind: 'table', connectionId: current.connectionId, table: { schema: instruction.schema, name: instruction.name }, title: instruction.name })
        break
      case 'openView':
        openPluginView(current.connectionId, { pluginId: current.pluginId, viewId: instruction.viewId, title: instruction.title, payload: instruction.payload }, { beside: instruction.beside, from: current.id })
        break
      case 'askAssistant':
        ws.activate(current.id)
        askAi({ prompt: instruction.text })
        break
      case 'state':
        ws.update(current.id, { state: instruction.value })
        break
    }
  }

  const onLoad = () => {
    if (!opened?.ok || !frame.current?.contentWindow) return
    port.current?.close()
    const channel = new MessageChannel()
    port.current = channel.port1
    channel.port1.onmessage = (event: MessageEvent) => {
      const m = event.data as { id?: unknown; method?: unknown; args?: unknown; type?: unknown } | null
      if (!m || typeof m !== 'object') return
      if (m.type === 'ready') return clearTimeout(handshake.current)
      if (m.type === 'key') return runForwardedKey(m as Parameters<typeof runForwardedKey>[0])
      if (typeof m.id !== 'number') return
      const id = m.id
      void api.pluginCall(tabRef.current.id, m.method as string, m.args).then(
        (answer: PluginCallAnswer) => {
          if (answer.ok && answer.instruction) apply(answer.instruction)
          channel.port1.postMessage(answer.ok ? { id, ok: true, value: answer.value } : { id, ok: false, error: answer.error })
        },
        (err: unknown) => {
          // Electron's bridge refuses values nested deeper than it can carry before main sees them.
          const tooDeep = /recursion depth/i.test(errorMessage(err))
          channel.port1.postMessage({ id, ok: false, error: tooDeep ? { code: 'LIMIT', message: 'The value is nested too deeply.' } : { code: 'UNKNOWN', message: errorMessage(err) } })
        },
      )
    }
    // The frame's origin is opaque: '*' is the only target that reaches it; the port is what carries anything.
    frame.current.contentWindow.postMessage({ type: 'dbm:init' }, '*', [channel.port2])
    clearTimeout(handshake.current)
    handshake.current = setTimeout(() => {
      port.current?.close()
      port.current = undefined
      void api.pluginFrameOnOwnPage(tabRef.current.id).then(
        (own) => setLeft(own ? 'no-sdk' : 'left'),
        () => setLeft('left'),
      )
    }, HANDSHAKE_MS)
    const { theme, highContrast } = look()
    channel.port1.postMessage({
      type: 'context',
      sharedStorage: opened.sharedStorage,
      context: { ...opened.context, state: tabRef.current.state, theme, highContrast, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone },
    })
    channel.port1.postMessage({ type: 'event', event: 'visibility', value: { visible } })
  }

  useEffect(() => () => port.current?.close(), [])

  if (!opened) return null
  if (!opened.ok) {
    return (
      <EmptyState icon={<Puzzle size={28} />} title={tr(REASONS[opened.reason] ?? 'This plugin can’t be shown.')}>
        {opened.reason === 'disabled' || opened.reason === 'broken' ? (
          <Button size="sm" onClick={() => useUi.getState().set({ modal: { kind: 'settings', section: 'plugins' } })}>
            {tr('Open Settings → Plugins')}
          </Button>
        ) : null}
      </EmptyState>
    )
  }
  if (left) {
    return (
      <EmptyState icon={<Puzzle size={28} />} title={left === 'no-sdk' ? tr('The plugin’s page did not start: it has to load /@dbm/sdk.js.') : tr('The plugin tried to leave its page and was stopped.')}>
        <Button
          size="sm"
          onClick={() => {
            setLeft(false)
            setFrameKey((k) => k + 1)
          }}
        >
          {tr('Reload')}
        </Button>
      </EmptyState>
    )
  }
  return (
    <iframe
      key={`${tab.id}:${frameKey}`}
      ref={frame}
      title={opened.title}
      name={pluginFrameName(tab.id)}
      src={opened.url}
      // No allow-same-origin: an opaque origin, no cookies or storage, no reach into the app's page.
      sandbox="allow-scripts allow-forms"
      className="block h-full w-full border-0"
      onLoad={onLoad}
    />
  )
}
