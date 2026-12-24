/**
 * Registers the shell worker (`sw.ts`, built to `sw.js`). Only the product
 * build calls this, and only where the browser has service workers. A failure
 * is a warning with no address and no error text in it: the editor works
 * without the worker, only offline use is lost.
 */
export const registerShell = (): void => {
  if (!('serviceWorker' in navigator)) return
  navigator.serviceWorker.register('./sw.js', { updateViaCache: 'none' }).catch(() => {
    console.warn('Dipper: this browser cannot keep the editor for offline use')
  })
}
