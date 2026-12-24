/**
 * What the page does so that Dipper can live on a home screen: which pages
 * name the manifest, who is told how to add a document, and asking the browser
 * to keep what is stored.
 */

/** The parts of `navigator` that are looked at. `standalone` exists only on iPhones and iPads, and is true in an app. */
export interface Device {
  readonly userAgent: string
  readonly standalone?: boolean
}

/** Set when the hint about the Home Screen was closed. */
const HINT_KEY = 'dipper-install-hint'

/**
 * Every page names the manifest, but not a document page on an iPhone or iPad.
 * With a manifest, iOS opens the icon at the manifest's start address, without
 * the document and its key, and its storage is not Safari's, so the list there
 * is empty. Without one, the icon keeps the whole address of the page. The key
 * then stays where a bookmark would keep it, and in no manifest. A script adds
 * the link, because taking out one that the page came with is too late for iOS.
 */
export const wantsManifest = (device: Device, onDocument: boolean): boolean => !(onDocument && device.standalone !== undefined)

/** Safari names itself with `Version/`. The other browsers on iOS do not, and have their menus elsewhere. */
export const wantsHint = (device: Device): boolean => device.standalone === false && device.userAgent.includes(' Version/')

export const linkManifest = (onDocument: boolean): void => {
  if (!wantsManifest(navigator, onDocument)) return
  const link = document.createElement('link')
  link.rel = 'manifest'
  link.href = './manifest.webmanifest'
  document.head.append(link)
}

/** Shows the hint until it is closed once on this device. */
export const showInstallHint = (box: HTMLElement): void => {
  if (!wantsHint(navigator)) return
  try {
    if (localStorage.getItem(HINT_KEY) !== null) return
  } catch {
    return // No storage to remember the answer in: no hint, or it would come back on every visit.
  }
  box.hidden = false
  box.querySelector('button')?.addEventListener('click', () => {
    box.hidden = true
    localStorage.setItem(HINT_KEY, 'closed')
  })
}

/**
 * Asks the browser to keep this site's storage when space runs low. True when
 * it does. A browser that has no such question, as on a plain `http` address,
 * may clear the storage, so the answer is false.
 */
export const keepStorage = async (storage: Pick<StorageManager, 'persisted' | 'persist'> | undefined): Promise<boolean> => {
  try {
    return storage !== undefined && ((await storage.persisted()) || (await storage.persist()))
  } catch {
    return false
  }
}
