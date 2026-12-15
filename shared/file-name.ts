/** Nombres reservados por Windows para dispositivos: no pueden usarse como nombre de archivo. */
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])$/i

/**
 * Nombre sugerido seguro para «Guardar como»: sin rutas, sin caracteres prohibidos en Windows, sin
 * nombres reservados (`.`, `..`, CON, NUL, COM1…) y con la extensión pedida. Si no queda nada válido,
 * usa `fallback`.
 */
export function safeFileName(value: string, extension: string, fallback: string): string {
  const ext = extension.startsWith('.') ? extension.toLowerCase() : `.${extension.toLowerCase()}`
  const base = (value.split(/[\\/]/).at(-1) ?? '')
    .replace(/[<>:"|?*\u0000-\u001f\u007f]/g, '')
    .trim()
    .replace(/[. ]+$/, '')
  const stem = base.toLowerCase().endsWith(ext) ? base.slice(0, -ext.length).replace(/[. ]+$/, '') : base
  const valid = stem.length > 0 && !/^\.+$/.test(stem) && !WINDOWS_RESERVED.test(stem.split('.')[0]!) && stem.length <= 120
  return `${valid ? stem : fallback}${ext}`
}
