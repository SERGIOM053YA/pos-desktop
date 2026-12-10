import { useState, type ReactNode } from 'react'
import { Button } from '@/components/ui/button'
import { Alert, Card } from '@/components/ui/primitives'

export function AuthLayout({ title, subtitle, children }: { title: string; subtitle?: string; children: ReactNode }) {
  return (
    <div className="grid h-full place-items-center bg-gradient-to-br from-secondary to-background p-6">
      <Card className="w-full max-w-md p-7">
        <div className="mb-6">
          <div className="text-sm font-semibold text-primary">POS Desktop</div>
          <h1 className="mt-1 text-2xl font-semibold tracking-tight">{title}</h1>
          {subtitle && <p className="mt-1 text-sm text-muted-foreground">{subtitle}</p>}
        </div>
        {children}
      </Card>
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
      <div className="rounded-lg border-2 border-dashed bg-muted px-4 py-5 text-center font-mono text-2xl font-semibold tracking-widest select-all">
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
