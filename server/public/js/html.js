// Safe templates without a framework: every interpolated value is text (escaped) unless it is a node built by
// html``, so user names, device names or a brand name can never become markup.
//
//   html`<a href=${url} @click=${fn} ?disabled=${off}>${label}</a>`
//   attributes: name=${v} (escaped, URLs checked), @event=${fn} (listener), ?flag=${bool} (present or not)

const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }
export const escapeText = value => String(value).replace(/[&<>"']/g, c => ESCAPES[c])

const SCRIPT_URL = /^(javascript|data|vbscript):/i
export function safeUrl(value) {
  const text = String(value).trim()
  return SCRIPT_URL.test(text.replace(/[\s\x00-\x1f]/g, '')) ? '#' : text
}

const URL_ATTRS = new Set(['href', 'src', 'action', 'formaction', 'xlink:href'])

export function html(strings, ...values) {
  let out = ''
  const slots = []
  const parts = [...strings] // the template's own array is frozen; a quote after a value is trimmed off the copy
  parts.forEach((part, i) => {
    out += part
    if (i >= values.length) return
    const value = values[i]
    const attr = /\s([@?]?)([\w:-]+)=("?)$/.exec(out)
    if (attr) {
      const [match, kind, name, quote] = attr
      out = out.slice(0, out.length - match.length) + ' '
      if (quote) parts[i + 1] = parts[i + 1].replace(/^"/, '')
      if (kind === '@') {
        slots.push(value)
        out += `data-h-on-${name}="${slots.length - 1}"`
      } else if (kind === '?') {
        if (value) out += name
      } else if (value !== null && value !== undefined && value !== false) {
        out += `${name}="${escapeText(URL_ATTRS.has(name.toLowerCase()) ? safeUrl(value) : value)}"`
      }
      return
    }
    if (value === null || value === undefined || value === false) return
    if (typeof value === 'object' && (value.nodeType || Array.isArray(value))) {
      slots.push(value)
      out += `<!--h${slots.length - 1}-->`
    } else out += escapeText(value)
  })
  const template = document.createElement('template')
  template.innerHTML = out
  const walker = document.createTreeWalker(template.content, NodeFilter.SHOW_COMMENT)
  const comments = []
  while (walker.nextNode()) if (/^h\d+$/.test(walker.currentNode.data)) comments.push(walker.currentNode)
  for (const comment of comments) {
    const value = slots[Number(comment.data.slice(1))]
    comment.replaceWith(...(Array.isArray(value) ? value.flat(Infinity).filter(Boolean) : [value]))
  }
  for (const element of template.content.querySelectorAll('*')) {
    for (const { name, value } of [...element.attributes]) {
      if (!name.startsWith('data-h-on-')) continue
      element.addEventListener(name.slice(10), slots[Number(value)])
      element.removeAttribute(name)
    }
  }
  return template.content
}

export const render = (target, fragment) => target.replaceChildren(fragment)
