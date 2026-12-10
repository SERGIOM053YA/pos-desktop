import type { PosApi } from '@shared/ipc'

declare global {
  interface Window {
    /** API expuesta por el Preload. Única vía de comunicación con el Main Process. */
    pos: PosApi
  }
}

export {}
