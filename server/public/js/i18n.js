// English and Italian: flat keys, {name} placeholders. The choice: the signed-in user's, then this browser's, then
// the browser language, then the instance default.

export const LANGUAGES = ['en', 'it']
let dictionary = {}
let current = 'en'

const stored = () => {
  try {
    return localStorage.getItem('tail-language')
  } catch {
    return null
  }
}

export function pickLanguage(user, settings) {
  const browser = (navigator.language ?? '').slice(0, 2)
  return [user?.language, stored(), browser, settings?.language].find(l => LANGUAGES.includes(l)) ?? 'en'
}

export async function loadLanguage(language) {
  const res = await fetch(`/i18n/${language}.json`)
  dictionary = await res.json()
  current = language
  document.documentElement.lang = language
  try {
    localStorage.setItem('tail-language', language)
  } catch {}
}

export const language = () => current
export const t = (key, vars = {}) => String(dictionary[key] ?? key).replace(/\{(\w+)\}/g, (_, name) => vars[name] ?? '')
