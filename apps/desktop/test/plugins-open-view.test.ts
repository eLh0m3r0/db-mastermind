import { describe, expect, it, vi } from 'vitest'

// The real workspace store and plugins module; what they reach of the app (main, dialogs, toasts) is a stub.
vi.stubGlobal('window', globalThis)
const anything = new Proxy({}, { get: () => async () => undefined })
vi.mock('@/lib/api', () => ({ api: anything, bridge: { on: () => () => undefined } }))
vi.mock('@/lib/i18n', () => ({ t: (s: string) => s, tp: (s: string) => s }))
vi.mock('@/components/ui/ConfirmDialog', () => ({ askChoice: async () => null, confirmAction: async () => false }))
vi.mock('@/store/ui', () => ({ toast: () => undefined, useUi: { getState: () => ({ set: () => undefined }) } }))
vi.mock('@/store/connections', () => ({ useConnections: { getState: () => ({ list: [], runtime: {} }) } }))
vi.mock('../src/renderer/src/store/ui', () => ({ toast: () => undefined, useUi: { getState: () => ({ set: () => undefined }) } }))
vi.mock('@/lib/utils', () => {
  let n = 0
  return { debounce: (fn: () => void) => Object.assign(() => undefined, { flush: fn, cancel: () => undefined }), uid: (p: string) => `${p}-${++n}`, errorMessage: String }
})
// (The plugins module reaches the store through the alias: the same module as the test's.)
vi.mock('@/store/workspace', async () => await import('../src/renderer/src/store/workspace'))

const { useWorkspace } = await import('../src/renderer/src/store/workspace')
const { openPluginView } = await import('../src/renderer/src/features/plugins/plugins')

const entry = { pluginId: 'example.history', viewId: 'history', title: 'History' }

describe('opening a plugin view', () => {
  it('from a menu shows the open tab again; from the plugin (dbm.ui.openView) always a new tab, beside the one that asked', () => {
    const ws = () => useWorkspace.getState()
    ws().newQuery('c1')
    const first = openPluginView('c1', entry)
    expect(openPluginView('c1', entry)).toBe(first)
    ws().update(first, { state: { page: 3 } })

    const asked = openPluginView('c1', { ...entry, title: 'History (2)' }, { from: first, beside: true })
    expect(asked).not.toBe(first)
    // The split shows the asking tab on the left and the new one on the right, not one tab twice.
    expect(ws().split).toEqual({ left: first, right: asked })
    const again = openPluginView('c1', entry, { from: first })
    expect(new Set([first, asked, again]).size).toBe(3)

    const tabs = ws().tabs.filter((t) => t.kind === 'plugin')
    expect(tabs.map((t) => t.id)).toEqual(expect.arrayContaining([first, asked, again]))
    expect(tabs.find((t) => t.id === asked)).toMatchObject({ title: 'History (2)', viewId: 'history' })
    expect(tabs.find((t) => t.id === asked)).not.toHaveProperty('state')
    expect(tabs.find((t) => t.id === first)).toMatchObject({ state: { page: 3 } })
  })
})
