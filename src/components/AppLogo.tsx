/**
 * Logotipo de POS Desktop: ticket térmico sobre un cuadro azul primario.
 * Es la misma figura que dibuja `scripts/make-icon.mjs` para `build/icon.ico`.
 */
export function AppLogo({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 64 64" className={className} aria-hidden focusable="false">
      <rect width="64" height="64" rx="14" fill="#1d4ed8" />
      <path d="M18 10h28a2 2 0 0 1 2 2v40l-5-4-5 4-6-4-6 4-5-4-5 4V12a2 2 0 0 1 2-2z" fill="#ffffff" />
      <rect x="22" y="17" width="20" height="3" rx="1.5" fill="#93c5fd" />
      <rect x="22" y="24" width="14" height="3" rx="1.5" fill="#93c5fd" />
      <rect x="22" y="31" width="17" height="3" rx="1.5" fill="#93c5fd" />
      <rect x="22" y="39" width="20" height="4" rx="2" fill="#1d4ed8" />
    </svg>
  )
}
