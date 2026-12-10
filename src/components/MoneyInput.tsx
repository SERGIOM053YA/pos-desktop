import type { ComponentProps } from 'react'
import { parseMoney } from '@shared/money'
import { Input } from '@/components/ui/primitives'

/** Texto capturado → centavos (sin flotantes); null si está vacío o no es un importe válido. */
export function moneyValue(text: string): number | null {
  return text.trim() === '' ? null : parseMoney(text)
}

/** Campo de importe en pesos. Acepta "125.5", "$1,250.00" o "80"; marca inválido lo que no lo es. */
export function MoneyInput({ value, onValueChange, ...props }: Omit<ComponentProps<'input'>, 'value' | 'onChange'> & { value: string; onValueChange: (v: string) => void }) {
  const invalid = value.trim() !== '' && parseMoney(value) === null
  return (
    <div className="relative">
      <span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-sm text-muted-foreground">$</span>
      <Input
        {...props}
        inputMode="decimal"
        aria-invalid={invalid || props['aria-invalid']}
        className={`pl-6 text-right tabular-nums ${props.className ?? ''}`}
        value={value}
        onChange={(e) => onValueChange(e.target.value)}
      />
    </div>
  )
}
