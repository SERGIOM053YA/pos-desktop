/** Tipos de scripts/check-license-key.mjs (guardia de `npm run dist`). */
export declare const PLACEHOLDER_KEY_FINGERPRINT: string
export declare function checkLicenseKeySource(source: string, env?: Record<string, string | undefined>): { ok: boolean; message: string }
