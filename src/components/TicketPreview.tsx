import { TICKET_CSS } from '@shared/ticket-html'

/**
 * Vista previa del ticket con el mismo HTML que se imprime. El HTML viene del Main Process y todo
 * dato capturado ya está escapado (renderTicketBody).
 */
export function TicketPreview({ html }: { html: string }) {
  return (
    <div className="flex justify-center rounded-md border bg-muted/40 p-4">
      <style>{TICKET_CSS}</style>
      <div className="bg-white shadow-sm" dangerouslySetInnerHTML={{ __html: html }} />
    </div>
  )
}
