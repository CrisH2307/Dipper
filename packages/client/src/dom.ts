/** The element with this id. Throws when the page markup and the script disagree. */
export const byId = <T extends HTMLElement = HTMLElement>(id: string): T => {
  const node = document.getElementById(id)
  if (node === null) throw new Error(`missing element #${id}`)
  return node as T
}

/**
 * The element with this id, or null. For the parts of a page that the product
 * build leaves out (`product.ts`): the script then skips them.
 */
export const findId = <T extends HTMLElement = HTMLElement>(id: string): T | null => document.getElementById(id) as T | null

/**
 * Create an element. Children that are strings become text nodes, never
 * markup, so text from the network or from a document cannot inject HTML.
 */
export const el = <K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: Readonly<Record<string, string>> = {},
  ...children: Array<Node | string>
): HTMLElementTagNameMap[K] => {
  const node = document.createElement(tag)
  for (const [name, value] of Object.entries(attrs)) node.setAttribute(name, value)
  node.append(...children)
  return node
}
