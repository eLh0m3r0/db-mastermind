import { runCommand } from './commands'
import { useWorkspace } from '@/store/workspace'
import { isMac } from './api'

/**
 * App shortcuts live here, not in native menu accelerators: one implementation for every platform,
 * and they work inside inputs and in tests. The menu only displays them (registerAccelerator: false).
 */
const KEYMAP: Record<string, string> = {
  'Mod+t': 'new-query',
  'Mod+o': 'open-model',
  'Mod+Shift+o': 'open-sql-file',
  'Mod+Shift+n': 'new-connection',
  'Mod+w': 'close-tab',
  'Mod+Shift+t': 'reopen-tab',
  'Mod+s': 'save-query',
  'Mod+k': 'palette',
  'Mod+p': 'quick-open',
  'Mod+b': 'toggle-sidebar',
  'Mod+j': 'toggle-ai',
  F5: 'refresh-schema',
  'Mod+Enter': 'run-current',
  'Mod+Shift+Enter': 'run-all',
  'Mod+.': 'cancel-query',
  // Three modifiers: neither is pressed by accident.
  'Mod+Shift+Alt+Enter': 'commit-transaction',
  'Mod+Shift+Alt+Backspace': 'rollback-transaction',
  'Mod+Shift+f': 'format-sql',
  'Mod+Shift+e': 'export',
  'Mod+i': 'ask-ai',
  // On Windows and Linux Ctrl+Y is Redo and Ctrl+H Find and replace in the editor (SSMS, VS Code): History is
  // Ctrl+Shift+H there. On a Mac Redo is ⇧⌘Z, so ⌘Y is free.
  ...(isMac ? { 'Mod+y': 'history' } : { 'Mod+Shift+h': 'history' }),
  'Mod+,': 'settings',
  'Mod+\\': 'split-view',
}

/** The app-wide shortcuts written the Mac way (⇧⌘O), for `keys()` and Help → Keyboard Shortcuts. */
export function appShortcuts(): { command: string; mac: string }[] {
  const glyph: Record<string, string> = { Mod: '⌘', Shift: '⇧', Alt: '⌥', Enter: '↵', Backspace: '⌫' }
  const order = ['⌥', '⇧', '⌘']
  return Object.entries(KEYMAP).map(([sig, command]) => {
    const parts = sig.split('+').map((p, i, all) => (p === '' && i === all.length - 1 ? '+' : p))
    const key = parts.pop()!
    const mods = parts.map((p) => glyph[p] ?? p).sort((a, b) => order.indexOf(a) - order.indexOf(b))
    return { command, mac: mods.join('') + (glyph[key] ?? (key.length === 1 ? key.toUpperCase() : key)) }
  })
}

function signature(e: Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'metaKey' | 'shiftKey' | 'altKey'>): string {
  const parts: string[] = []
  if (e.metaKey || e.ctrlKey) parts.push('Mod')
  if (e.shiftKey) parts.push('Shift')
  if (e.altKey) parts.push('Alt')
  parts.push(e.key.length === 1 ? e.key.toLowerCase() : e.key)
  return parts.join('+')
}

/** What a key forwarded from a plugin's frame may do: move between tabs and open the app's own panels, nothing else. */
const FROM_PLUGINS = new Set(['new-query', 'close-tab', 'palette', 'quick-open', 'settings', 'toggle-sidebar', 'toggle-ai'])

type KeyLike = Pick<KeyboardEvent, 'key' | 'code' | 'ctrlKey' | 'metaKey' | 'shiftKey' | 'altKey' | 'defaultPrevented' | 'preventDefault'>

/** A keydown a plugin's frame forwarded (the SDK sends Ctrl/⌘ and function keys the plugin left alone). */
export function runForwardedKey(k: { key: unknown; code: unknown; ctrlKey: unknown; metaKey: unknown; shiftKey: unknown; altKey: unknown }): void {
  if (typeof k.key !== 'string' || typeof k.code !== 'string' || k.key.length > 32 || k.code.length > 32) return
  onKey({ key: k.key, code: k.code, ctrlKey: k.ctrlKey === true, metaKey: k.metaKey === true, shiftKey: k.shiftKey === true, altKey: k.altKey === true, defaultPrevented: false, preventDefault: () => {} }, FROM_PLUGINS)
}

function onKey(e: KeyLike, only?: Set<string>) {
  // Editors and grids handle their own keys first and mark them handled.
  if (e.defaultPrevented) return
  const sig = signature(e)
  // Czech and other layouts type ě, š, č… on the digit row: match the physical key.
  const digit = (e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey ? /^Digit([1-9])$/.exec(e.code)?.[1] : /^Mod\+([1-9])$/.exec(sig)?.[1]
  if (digit) {
    const ws = useWorkspace.getState()
    const index = digit === '9' ? ws.tabs.length - 1 : Number(digit) - 1
    const tab = ws.tabs[index]
    if (tab) {
      e.preventDefault()
      ws.activate(tab.id)
    }
    return
  }
  // Next / previous tab: Ctrl+Tab everywhere, ⌘⇧] / ⌘⇧[ on a Mac (Safari, Chrome, VS Code), Ctrl+PageDown / PageUp.
  const step =
    e.ctrlKey && e.key === 'Tab'
      ? e.shiftKey
        ? -1
        : 1
      : isMac && e.metaKey && e.shiftKey && !e.altKey && (e.code === 'BracketRight' || e.code === 'BracketLeft')
        ? e.code === 'BracketRight'
          ? 1
          : -1
        : e.ctrlKey && !e.shiftKey && !e.altKey && (e.key === 'PageDown' || e.key === 'PageUp')
          ? e.key === 'PageDown'
            ? 1
            : -1
          : 0
  if (step) {
    const ws = useWorkspace.getState()
    const i = ws.tabs.findIndex((t) => t.id === ws.activeTabId)
    const next = ws.tabs[(i + step + ws.tabs.length) % ws.tabs.length]
    if (next) {
      e.preventDefault()
      ws.activate(next.id)
    }
    return
  }
  const command = KEYMAP[sig]
  if (!command || (only && !only.has(command))) return
  e.preventDefault()
  runCommand(command)
}

export function installKeymap(): () => void {
  const listener = (e: KeyboardEvent) => onKey(e)
  window.addEventListener('keydown', listener)
  return () => window.removeEventListener('keydown', listener)
}
