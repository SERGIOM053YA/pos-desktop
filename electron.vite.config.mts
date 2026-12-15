import { resolve } from 'node:path'
import { defineConfig } from 'electron-vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

/**
 * CSP estricta en el build de producción (sección 2.3): sin scripts remotos, sin eval, sin red.
 * En desarrollo no se aplica porque el servidor de Vite inyecta scripts para recarga en caliente.
 */
const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  // Bloque 4A: imágenes de producto del protocolo propio de solo lectura (pos-media://product/<archivo>).
  "img-src 'self' data: blob: pos-media:",
  "font-src 'self' data:",
  "connect-src 'none'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-src 'none'"
].join('; ')

const cspPlugin = {
  name: 'pos-csp',
  apply: 'build' as const,
  transformIndexHtml: (html: string) =>
    html.replace('<head>', `<head>\n    <meta http-equiv="Content-Security-Policy" content="${CSP}" />`)
}

const alias = {
  '@shared': resolve(import.meta.dirname, 'shared'),
  '@': resolve(import.meta.dirname, 'src')
}

export default defineConfig({
  main: {
    resolve: { alias },
    build: {
      outDir: 'out/main',
      rolldownOptions: { input: { index: resolve(import.meta.dirname, 'electron/main.ts') } }
    }
  },
  preload: {
    resolve: { alias },
    build: {
      outDir: 'out/preload',
      rolldownOptions: { input: { index: resolve(import.meta.dirname, 'electron/preload.ts') } }
    }
  },
  renderer: {
    root: resolve(import.meta.dirname, 'src'),
    resolve: { alias },
    plugins: [react(), tailwindcss(), cspPlugin],
    build: {
      outDir: resolve(import.meta.dirname, 'out/renderer'),
      // PERF-002: electron-vite no minifica por omisión; el Renderer sí se minifica (menos que parsear al arrancar).
      minify: true,
      rolldownOptions: { input: { index: resolve(import.meta.dirname, 'src/index.html') } }
    }
  }
})
