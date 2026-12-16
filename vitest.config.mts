import { resolve } from 'node:path'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  resolve: {
    alias: {
      '@shared': resolve(import.meta.dirname, 'shared'),
      '@': resolve(import.meta.dirname, 'src')
    }
  },
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts', 'tests/**/*.test.tsx'],
    testTimeout: 20000,
    coverage: {
      provider: 'v8',
      include: [
        'electron/services/**/*.ts',
        'electron/database/**/*.ts',
        'electron/ipc/**/*.ts',
        'electron/session.ts',
        'electron/bootstrap.ts',
        'electron/printing/print-timeout.ts',
        'shared/**/*.ts',
        'src/pages/pos/cart.ts',
        'src/pages/pos/shortcuts.ts',
        'src/app/idle.ts'
      ],
      thresholds: {
        'electron/services/**': { lines: 80, functions: 80, statements: 80, branches: 75 },
        // N4: además del agregado, estos dos servicios deben superar 75 % de ramas cada uno.
        'electron/services/settings.service.ts': { branches: 75 },
        'electron/services/ticket.service.ts': { branches: 75 },
        // Bloque 4C: los servicios de licencia y nube deben cubrirse por sí solos, no apoyados en el agregado.
        'electron/services/license.service.ts': { lines: 90, branches: 85 },
        'electron/services/license-token.ts': { lines: 90, branches: 85 },
        'electron/ipc/license-policy.ts': { lines: 100, branches: 100 },
        'electron/services/cloud-backup.service.ts': { lines: 85, branches: 75 },
        'electron/services/webdav-client.ts': { lines: 85, branches: 80 },
        'electron/services/backup-crypto.ts': { lines: 90, branches: 80 }
      }
    }
  }
})
