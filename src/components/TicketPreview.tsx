import { useCallback, useRef, useState } from 'react'
import { TICKET_CONTENT_WIDTH, TICKET_CSS } from '@shared/ticket-html'
import type { TicketPaperSize } from '@shared/types'

/** Documento aislado del ticket: sus estilos viven solo dentro del iframe y nunca tocan la interfaz. */
export function ticketPreviewDocument(html: string): string {
  return `<!DOCTYPE html><html lang="es"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<style>html,body{margin:0;padding:0;background:#fff;overflow:hidden}${TICKET_CSS}</style></head>
<body>${html}</body></html>`
}

/** Tamaño de papel declarado por el HTML del ticket (data-paper); 80 mm si no lo indica. */
export function previewPaper(html: string): TicketPaperSize {
  const m = /data-paper="(58mm|80mm|letter)"/.exec(html)
  return (m?.[1] as TicketPaperSize | undefined) ?? '80mm'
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
  const paper = previewPaper(html)
  const frame = useRef<HTMLIFrameElement>(null)
  const [size, setSize] = useState<{ width: number | null; height: number }>({ width: null, height: INITIAL_HEIGHT })
  const measure = useCallback(() => {
    const doc = frame.current?.contentDocument
    const ticket = doc?.querySelector('.pos-ticket') as HTMLElement | null | undefined
    const height = ticket?.offsetHeight ?? doc?.documentElement.scrollHeight
    if (height && height > 0) setSize({ width: ticket?.offsetWidth || null, height })
  }, [])
  // UX-4A-001: en Carta el ticket mide 190 mm y tiene 4 columnas; en ventanas angostas (1024×680) el
  // contenedor se desplaza en horizontal en lugar de comprimir el iframe y recortar «Importe».
  // `mx-auto` (y no `justify-center`) para que, si el ticket no cabe, su borde izquierdo siga visible.
  const letter = paper === 'letter'
  return (
    <div className="overflow-x-auto rounded-lg border bg-slate-100 p-4" data-testid="ticket-preview-scroll">
      <iframe
        ref={frame}
        title="Vista previa del ticket"
        srcDoc={ticketPreviewDocument(html)}
        sandbox="allow-same-origin"
        onLoad={measure}
        data-paper={paper}
        style={{
          height: size.height,
          width: size.width ?? TICKET_CONTENT_WIDTH[paper],
          minWidth: letter ? TICKET_CONTENT_WIDTH.letter : undefined
        }}
        className={`mx-auto block border-0 bg-white shadow-raised ${letter ? '' : 'max-w-full'}`.trim()}
      />
    </div>
  )
}
