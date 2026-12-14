/**
 * Connections the user disconnected (the window's Disconnect) and has not connected again since. Code that connects on
 * demand without the user (plugin calls) leaves them alone, as the window does with `runtime.byUser`.
 */
const disconnected = new Set<string>()

export const markUserDisconnected = (id: string) => void disconnected.add(id)
export const markConnected = (id: string) => void disconnected.delete(id)
export const isUserDisconnected = (id: string) => disconnected.has(id)
