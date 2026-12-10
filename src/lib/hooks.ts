import { useCallback, useEffect, useRef, useState, type DependencyList } from 'react'
import { toast } from 'sonner'
import { ApiError, errorMessage } from './api'

/** Carga datos del Main Process y expone recarga, sin dejar promesas colgadas al desmontar. */
export function useLoad<T>(loader: () => Promise<T>, deps: DependencyList) {
  const [data, setData] = useState<T | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const seq = useRef(0)

  const reload = useCallback(async () => {
    const id = ++seq.current
    setLoading(true)
    try {
      const value = await loader()
      if (id === seq.current) {
        setData(value)
        setError(null)
      }
    } catch (e) {
      if (id === seq.current) setError(errorMessage(e))
    } finally {
      if (id === seq.current) setLoading(false)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps)

  useEffect(() => {
    void reload()
  }, [reload])

  return { data, loading, error, reload, setData }
}

/** Ejecuta una acción, muestra el error de negocio y devuelve los errores por campo. */
export function useAction() {
  const [busy, setBusy] = useState(false)
  const [fields, setFields] = useState<Record<string, string>>({})
  const [message, setMessage] = useState<string | null>(null)

  const run = useCallback(async <T,>(action: () => Promise<T>, success?: string): Promise<T | undefined> => {
    setBusy(true)
    setFields({})
    setMessage(null)
    try {
      const result = await action()
      if (success) toast.success(success)
      return result
    } catch (e) {
      const msg = errorMessage(e)
      setMessage(msg)
      if (e instanceof ApiError) setFields(e.fields)
      return undefined
    } finally {
      setBusy(false)
    }
  }, [])

  const reset = useCallback(() => {
    setFields({})
    setMessage(null)
  }, [])

  return { busy, fields, message, run, reset }
}
