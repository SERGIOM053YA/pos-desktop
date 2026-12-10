import { Component, type ErrorInfo, type ReactNode } from 'react'
import { AlertTriangle } from 'lucide-react'
import { Button } from '@/components/ui/button'

interface Props {
  children: ReactNode
  /** Texto del área afectada, para el mensaje. */
  area?: string
  /** Acción adicional al reintentar (p. ej. volver a una pantalla segura). */
  onReset?: () => void
}

interface State {
  error: Error | null
}

/**
 * FE-001: un error inesperado al renderizar una pantalla no deja el POS en blanco. Se muestra un
 * aviso y se puede reintentar o cambiar de pantalla desde el menú (que vive fuera del límite).
 */
export class ErrorBoundary extends Component<Props, State> {
  override state: State = { error: null }

  static getDerivedStateFromError(error: Error): State {
    return { error }
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    // La consola del Renderer es la única bitácora disponible aquí; sin datos de formularios.
    console.error(`[ErrorBoundary] ${this.props.area ?? 'interfaz'}: ${error.message}`, info.componentStack)
  }

  private reset = () => {
    this.setState({ error: null })
    this.props.onReset?.()
  }

  override render(): ReactNode {
    if (!this.state.error) return this.props.children
    return (
      <div role="alert" className="mx-auto mt-16 max-w-md rounded-lg border bg-card p-8 text-center shadow-sm">
        <AlertTriangle className="mx-auto mb-3 size-10 text-destructive" />
        <h2 className="text-lg font-semibold">Algo salió mal en {this.props.area ?? 'esta pantalla'}</h2>
        <p className="mt-1 text-sm text-muted-foreground">
          La información guardada no se afectó. Puedes reintentar o elegir otra opción del menú.
        </p>
        <p className="mt-3 break-words text-xs text-muted-foreground">{this.state.error.message}</p>
        <div className="mt-5 flex justify-center">
          <Button onClick={this.reset}>Reintentar</Button>
        </div>
      </div>
    )
  }
}
