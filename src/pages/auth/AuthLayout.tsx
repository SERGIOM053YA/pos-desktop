import { useState, type ComponentType, type ReactNode } from 'react'
import { ScanBarcode, ShieldCheck, WifiOff } from 'lucide-react'
import { AppLogo } from '@/components/AppLogo'
import { Button } from '@/components/ui/button'
import { Alert, Card } from '@/components/ui/primitives'

const HIGHLIGHTS: Array<{ icon: ComponentType<{ className?: string }>; text: string }> = [
  { icon: WifiOff, text: 'Funciona sin conexión a Internet' },
  { icon: ScanBarcode, text: 'Cobro rápido con escáner y teclado' },
  { icon: ShieldCheck, text: 'Tus datos se quedan en este equipo' }
]

/** Portada de escritorio: panel de marca a la izquierda y formulario a la derecha. */
export function AuthLayout({ title, subtitle, children }: { title: string; subtitle?: string; children: ReactNode }) {
  return (
    <div className="flex h-full overflow-auto bg-background">
      <section className="relative hidden w-[42%] max-w-xl shrink-0 flex-col justify-between overflow-hidden bg-sidebar p-10 text-white md:flex" aria-label="POS Desktop">
        <div className="absolute -right-24 -top-24 size-80 rounded-full bg-primary/30" aria-hidden />
        <div className="absolute -bottom-32 -left-16 size-96 rounded-full bg-primary/20" aria-hidden />
        <div className="relative flex items-center gap-3">
          <AppLogo className="size-11" />
          <div>
            <div className="text-lg font-semibold">POS Desktop</div>
            <div className="text-sm text-sidebar-muted">Punto de venta para tu negocio</div>
          </div>
        </div>
        <ul className="relative space-y-4">
          {HIGHLIGHTS.map((h) => (
            <li key={h.text} className="flex items-center gap-3 text-[15px] text-slate-200">
              <span className="grid size-9 shrink-0 place-items-center rounded-lg bg-white/10">
                <h.icon className="size-5 text-sky-300" aria-hidden />
              </span>
              {h.text}
            </li>
          ))}
        </ul>
        <p className="relative text-xs text-sidebar-muted">Versión de escritorio para Windows · sin conexión</p>
      </section>
      <div className="grid flex-1 place-items-center p-6">
        <Card className="w-full max-w-md p-8 shadow-raised">
          <div className="mb-6">
            <div className="flex items-center gap-2 md:hidden">
              <AppLogo className="size-7" />
              <span className="text-sm font-semibold text-primary">POS Desktop</span>
            </div>
            <h1 className="mt-1 text-2xl font-semibold tracking-tight">{title}</h1>
            {subtitle && <p className="mt-1.5 text-sm text-muted-foreground">{subtitle}</p>}
          </div>
          {children}
        </Card>
      </div>
    </div>
  )
}

/** Muestra el código de recuperación una sola vez y exige confirmar que se guardó (CA-002). */
export function RecoveryCodeNotice({ code, onConfirm }: { code: string; onConfirm: () => void }) {
  const [saved, setSaved] = useState(false)
  return (
    <div className="space-y-4">
      <Alert tone="warning">
        Este es tu código de recuperación. Se muestra <strong>una sola vez</strong>. Imprímelo o escríbelo y guárdalo en un lugar
        seguro: es la única forma de recuperar el acceso del Superadmin si olvidas la contraseña.
      </Alert>
      <div className="rounded-lg border-2 border-dashed border-slate-400 bg-muted px-4 py-5 text-center font-mono text-2xl font-semibold tracking-widest select-all">
        {code}
      </div>
      <div className="flex gap-2">
        <Button variant="outline" className="flex-1" onClick={() => window.print()}>
          Imprimir
        </Button>
      </div>
      <label className="flex items-center gap-2 text-sm">
        <input type="checkbox" checked={saved} onChange={(e) => setSaved(e.target.checked)} className="size-4" />
        Ya guardé el código en un lugar seguro
      </label>
      <Button className="w-full" disabled={!saved} onClick={onConfirm}>
        Continuar
      </Button>
    </div>
  )
}
