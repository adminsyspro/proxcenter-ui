/**
 * Starts one effect's async load and returns the effect cleanup that cancels it.
 *
 * The cleanup aborts `signal`: pass it to every `fetch` of the load so a load
 * started for an older selection, or for a dialog that has since closed,
 * rejects instead of writing its late answer. Its error handler and final step
 * run only while the load is still current.
 */
export function startEffectLoad(
  load: (signal: AbortSignal) => Promise<void>,
  handlers: { onError?: (error: unknown) => void; onSettled?: () => void } = {},
): () => void {
  const controller = new AbortController()
  const { signal } = controller

  void load(signal)
    .catch(error => {
      if (!signal.aborted) handlers.onError?.(error)
    })
    .finally(() => {
      if (!signal.aborted) handlers.onSettled?.()
    })

  return () => controller.abort()
}
