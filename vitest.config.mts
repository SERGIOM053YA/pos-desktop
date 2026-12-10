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
        'electron/services/ticket.service.ts': { branches: 75 }
      }
    }
  }
})
