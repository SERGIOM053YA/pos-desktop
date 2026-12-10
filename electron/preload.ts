import { contextBridge, ipcRenderer } from 'electron'
import { IPC, type PosApi } from '@shared/ipc'

/**
 * Expone solo funciones con nombre (window.pos.products.search(...)), nunca ipcRenderer.
 * Ninguna función acepta identidad: la sesión vive en el Main Process.
 */
const call = (channel: string) => (input?: unknown) => ipcRenderer.invoke(channel, input)

const api = Object.fromEntries(
  Object.entries(IPC).map(([group, channels]) => [
    group,
    Object.fromEntries(Object.entries(channels).map(([name, channel]) => [name, call(channel)]))
  ])
) as unknown as PosApi

contextBridge.exposeInMainWorld('pos', api)
