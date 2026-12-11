import { useCallback, useRef, useState } from 'react'
import { TICKET_CSS } from '@shared/ticket-html'

/** Documento aislado del ticket: sus estilos viven solo dentro del iframe y nunca tocan la interfaz. */
export function ticketPreviewDocument(html: string): string {
  return `<!DOCTYPE html><html lang="es"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<style>html,body{margin:0;padding:0;background:#fff;overflow:hidden}${TICKET_CSS}</style></head>
<body>${html}</body></html>`
}

/** Alto inicial mientras el iframe mide su contenido. */
const INITIAL_HEIGHT = 420

/**
 * Vista previa del ticket con el mismo HTML que se imprime. El HTML viene del Main Process y todo
 * dato capturado ya está escapado (renderTicketBody).
 *
 * Se pinta dentro de un iframe `srcDoc` con `sandbox="allow-same-origin"` (sin `allow-scripts`): ningún
 * script del documento se ejecuta y la hoja TICKET_CSS queda encapsulada, así no choca con los estilos
 * de la aplicación. `allow-same-origin` solo sirve para que la ventana mida la altura real del recibo.
 */
export function TicketPreview({ html }: { html: string }) {
  const frame = useRef<HTMLIFrameElement>(null)
  const [size, setSize] = useState<{ width: number | null; height: number }>({ width: null, height: INITIAL_HEIGHT })
  const measure = useCallback(() => {
    const doc = frame.current?.contentDocument
    const ticket = doc?.querySelector('.pos-ticket') as HTMLElement | null | undefined
    const height = ticket?.offsetHeight ?? doc?.documentElement.scrollHeight
    if (height && height > 0) setSize({ width: ticket?.offsetWidth || null, height })
  }, [])
  return (
    <div className="flex justify-center rounded-lg border bg-slate-100 p-4">
      <iframe
        ref={frame}
        title="Vista previa del ticket"
        srcDoc={ticketPreviewDocument(html)}
        sandbox="allow-same-origin"
        onLoad={measure}
        style={{ height: size.height, width: size.width ?? undefined }}
        className="w-[72mm] max-w-full border-0 bg-white shadow-raised"
      />
    </div>
  )
}
