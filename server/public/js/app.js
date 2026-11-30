// The browser app: boot (instance, setup, session, language, theme), the top-bar shell, and a History API router
// whose pages are modules returning a fragment.

import { ApiError, get, post, put } from './api.js'
import { html, render } from './html.js'
import { LANGUAGES, language, loadLanguage, pickLanguage, t } from './i18n.js'
import { alertBox, icon } from './icons.js'
import { onLive, startLive, stopLive } from './live.js'

const ROUTES = [
  ['/setup', 'setup', { open: true }],
  ['/login', 'login', { open: true }],
  ['/register', 'register', { open: true }],
  ['/invite/:token', 'invite', { open: true }],
  ['/reset/:token', 'reset', { open: true }],
  ['/', 'home', {}],
  ['/link', 'link', {}],
  ['/w/:code', 'workspace', {}],
  ['/w/:code/s/:id', 'session', {}],
  ['/trash', 'trash', {}],
  ['/stats', 'stats', {}],
  ['/pair', 'pair', {}],
  ['/profile', 'profile', {}],
  ['/admin/users', 'admin-users', { admin: true }],
  ['/admin/roles', 'admin-roles', { admin: true }],
  ['/admin/ssh', 'admin-ssh', { admin: true }],
  ['/ssh/approve/:id', 'ssh-approve', {}],
  ['/settings', 'settings', { admin: true }],
]

const state = { settings: null, session: null, setupNeeded: false, flash: null }

function match(path) {
  for (const [pattern, page, opts] of ROUTES) {
    const want = pattern.split('/')
    const have = path.split('/')
    if (want.length !== have.length) continue
    const params = {}
    if (want.every((part, i) => (part.startsWith(':') ? ((params[part.slice(1)] = decodeURIComponent(have[i])), true) : part === have[i])))
      return { page, params, ...opts }
  }
  return null
}

// ---------- theme ----------
function storedTheme() {
  try {
    return localStorage.getItem('tail-theme')
  } catch {
    return null
  }
}
function applyTheme(theme) {
  if (theme) document.documentElement.dataset.theme = theme
  else delete document.documentElement.dataset.theme
}
const isDark = () =>
  document.documentElement.dataset.theme === 'dark' ||
  (!document.documentElement.dataset.theme && matchMedia('(prefers-color-scheme: dark)').matches)
function rememberTheme(theme) {
  try {
    if (theme) localStorage.setItem('tail-theme', theme)
    else localStorage.removeItem('tail-theme')
  } catch {}
}
function toggleTheme() {
  const next = isDark() ? 'light' : 'dark'
  applyTheme(next)
  rememberTheme(next)
  showThemeToggle()
  // Signed in: the theme is the profile's, so every open page on every device follows.
  if (state.session) put('/api/profile/theme', { theme: next }).catch(() => {})
}

/** The theme toggle's icon and label follow the theme, in place. */
function showThemeToggle() {
  for (const button of document.querySelectorAll('[data-theme-toggle]')) {
    button.replaceChildren(icon(isDark() ? 'sun' : 'moon'))
    button.setAttribute('aria-label', isDark() ? t('nav.light') : t('nav.dark'))
  }
}

/** A signed-in person's theme and language come from the profile (another device may have changed them). */
async function followProfile() {
  const user = state.session?.user
  if (!user) return
  if (user.theme) {
    applyTheme(user.theme)
    rememberTheme(user.theme)
  }
  if (user.language && user.language !== language()) {
    await loadLanguage(user.language)
    return route()
  }
  showThemeToggle()
}

// ---------- shell ----------
let currentPage = null

function navLinks(path) {
  if (!state.session) return []
  const links = [['/', t('nav.home')], ['/link', t('nav.link')]]
  const user = state.session.user
  if (user.isAdmin || user.permissions.includes('workspace.trash')) links.push(['/trash', t('nav.trash')])
  if (user.isAdmin) links.push(['/admin/users', t('nav.users')], ['/settings', t('nav.settings')])
  return links.map(([href, label]) => html`<a class="navlink" href=${href} data-link aria-current=${path === href ? 'page' : null}>${label}</a>`)
}

async function switchLanguage(next) {
  await loadLanguage(next)
  if (state.session) await put('/api/profile/language', { language: next }).catch(() => {})
  route()
}

async function signOut() {
  await post('/api/logout').catch(() => {})
  stopLive()
  state.session = null
  location.assign('/login') // a full reload: nothing of this session (the workspace key of remote actions) stays
}

/** The workspaces in the sidebar: the overview's list, kept fresh by the live events. */
async function loadSideWorkspaces() {
  if (!state.session) return
  try {
    state.workspaces = (await get('/api/me/overview')).workspaces
  } catch {
    state.workspaces ??= []
  }
}
onLive(['workspaces'], async () => {
  await loadSideWorkspaces()
  // Only the side list changes. Redrawing the shell re-attaches the page, and a re-attached box loses its scroll and
  // focus: the remote terminal jumped to its top (and a phone's keyboard closed) at every saved turn.
  const side = document.getElementById('sidebar')
  if (side && state.session) side.replaceWith(sidebar(location.pathname))
  else if (currentPage) renderShell(currentPage)
})

// ---------- SSH certificates waiting for my approval: a bar above every page ----------
let pendingTimer = 0
async function loadSshPending() {
  if (!state.session) return
  state.sshPending = await get('/api/me/ssh/pending').catch(() => state.sshPending ?? [])
  clearTimeout(pendingTimer)
  // A request that runs out sends no event: look again when the first one expires.
  const first = Math.min(...state.sshPending.map(r => r.expires_at))
  if (Number.isFinite(first)) pendingTimer = setTimeout(showSshPending, Math.max(5000, first - Date.now() + 1000))
}
async function showSshPending() {
  await loadSshPending()
  document.getElementById('ssh-pending')?.replaceWith(sshBar(location.pathname))
}
onLive(['ssh'], showSshPending)

function sshBar(path) {
  const list = (state.sshPending ?? []).filter(r => path !== `/ssh/approve/${r.id}`)
  return html`<div id="ssh-pending" class="pending-bar" role="status">${list.map(r => html`<div class="alert alert--info pending-bar__item">${icon('key')}
    <span>${t('sshbar.line', { user: r.unix_user, server: r.server, from: r.device_kind === 'session' ? t('ssh.remoteSession') : r.device })}</span>
    <a class="btn btn--primary" href=${`/ssh/approve/${r.id}`} data-link>${t('sshok.approve')}</a></div>`)}</div>`.firstElementChild
}

function sidebar(path) {
  const user = state.session.user
  const link = (href, label, iconName, sub = false) =>
    html`<a class=${sub ? 'sidelink sidelink--sub' : 'sidelink'} href=${href} data-link aria-current=${path === href ? 'page' : null}>${iconName ? icon(iconName) : null}<span>${label}</span></a>`
  const admin = user.isAdmin
  return html`<aside class="sidebar" id="sidebar" aria-label=${t('nav.main')}>
    <a class="brand" href="/" data-link><img src=${state.settings.logo} alt="" width="36" height="36"><span>${state.settings.siteName}</span></a>
    <nav class="side-group" aria-label=${t('home.workspaces')}>
      ${link('/', t('nav.home'), 'home')}
      ${(state.workspaces ?? []).map(w => link(`/w/${w.code}`, w.name, null, true))}
      ${link('/stats', t('nav.stats'), 'chart')}
      ${link('/link', t('nav.link'), 'plus')}
      ${admin || user.permissions.includes('workspace.trash') ? link('/trash', t('nav.trash'), 'trash') : null}
    </nav>
    ${admin
      ? html`<nav class="side-group" aria-labelledby="side-admin"><p class="side-group__title" id="side-admin">${t('nav.admin')}</p>
          ${link('/admin/users', t('nav.users'), 'users')}${link('/admin/roles', t('nav.roles'), 'shield')}${link('/admin/ssh', t('nav.ssh'), 'key')}${link('/settings', t('nav.settings'), 'gear')}</nav>`
      : null}
    <div class="sidebar__foot">
      ${link('/profile', user.username, 'user')}
      <div class="sidebar__tools">
        <div class="segmented" role="group" aria-label=${t('nav.language')}>
          ${LANGUAGES.map(l => html`<button type="button" aria-pressed=${String(l === language())} @click=${() => switchLanguage(l)}>${l.toUpperCase()}</button>`)}
        </div>
        <button class="btn btn--icon" type="button" data-theme-toggle aria-label=${isDark() ? t('nav.light') : t('nav.dark')} @click=${toggleTheme}>${icon(isDark() ? 'sun' : 'moon')}</button>
        <button class="btn btn--icon" type="button" aria-label=${t('nav.signout')} @click=${signOut}>${icon('out')}</button>
      </div>
    </div>
  </aside>`
}

function renderShell(page) {
  const s = state.settings
  const path = location.pathname
  const crafted = s.crafted.text || s.crafted.name
  const name = s.crafted.link ? html`<a href=${s.crafted.link} rel="noopener">${s.crafted.name}</a>` : s.crafted.name
  const signature = crafted ? html`<footer class="signature">${s.crafted.logo ? html`<img src=${s.crafted.logo} alt="" width="22" height="22">` : null}<span>${s.crafted.text} ${name}</span></footer>` : null
  if (state.session) {
    render(document.body, html`<div class="app">
      <div class="mobilebar">
        <a class="brand" href="/" data-link><img src=${s.logo} alt="" width="36" height="36"><span>${s.siteName}</span></a>
        <button class="btn btn--icon" type="button" aria-expanded="false" aria-controls="sidebar" aria-label=${t('nav.menu')} @click=${toggleSidebar}>${icon('menu')}</button>
      </div>
      ${sidebar(path)}
      <div class="app__main">${sshBar(path)}<main id="page"></main>${signature}</div>
    </div>`)
    if (page) document.getElementById('page').append(page)
    return
  }
  const shell = html`
    <header class="topbar">
      <div class="topbar__inner">
        <a class="brand" href="/" data-link><img src=${s.logo} alt="" width="36" height="36"><span>${s.siteName}</span></a>
        <button class="btn btn--icon topbar__menu" type="button" aria-expanded="false" aria-controls="topnav" aria-label=${t('nav.menu')} @click=${toggleMenu}>${icon('menu')}</button>
        <nav class="topbar__nav" id="topnav" aria-label=${t('nav.main')}>${navLinks(path)}</nav>
        <div class="topbar__tools">
          <div class="segmented" role="group" aria-label=${t('nav.language')}>
            ${LANGUAGES.map(l => html`<button type="button" aria-pressed=${String(l === language())} @click=${() => switchLanguage(l)}>${l.toUpperCase()}</button>`)}
          </div>
          <button class="btn btn--icon" type="button" data-theme-toggle aria-label=${isDark() ? t('nav.light') : t('nav.dark')} @click=${toggleTheme}>${icon(isDark() ? 'sun' : 'moon')}</button>
          ${state.session ? html`<a class="navlink" href="/profile" data-link aria-current=${path === '/profile' ? 'page' : null}>${state.session.user.username}</a>` : null}
          ${state.session ? html`<button class="btn btn--icon" type="button" aria-label=${t('nav.signout')} @click=${signOut}>${icon('out')}</button>` : null}
        </div>
      </div>
    </header>
    <main id="page"></main>
    ${crafted ? html`<footer class="signature">${s.crafted.logo ? html`<img src=${s.crafted.logo} alt="" width="22" height="22">` : null}<span>${s.crafted.text} ${name}</span></footer>` : null}`
  render(document.body, shell)
  if (page) document.getElementById('page').append(page)
}

function toggleSidebar(event) {
  const app = event.currentTarget.closest('.app')
  const open = !app.hasAttribute('data-open')
  app.toggleAttribute('data-open', open)
  event.currentTarget.setAttribute('aria-expanded', String(open))
}

function toggleMenu(event) {
  const bar = event.currentTarget.closest('.topbar')
  const open = !bar.hasAttribute('data-open')
  bar.toggleAttribute('data-open', open)
  event.currentTarget.setAttribute('aria-expanded', String(open))
}

// ---------- router ----------
export function navigate(path, { replace = false } = {}) {
  clearTimeout(saving)
  if (!replace) history.replaceState({ ...history.state, scroll: scrollY }, '') // where this page was left
  if (replace) history.replaceState(null, '', path)
  else history.pushState(null, '', path)
  route()
}

export async function refreshSession() {
  try {
    state.session = await get('/api/session')
  } catch (error) {
    if (!(error instanceof ApiError) || error.status !== 401) throw error
    state.session = null
  }
  if (state.session) startLive()
  else stopLive()
  return state.session
}

// The profile changed somewhere (theme, language, name): this page follows.
onLive(['profile'], async () => {
  await refreshSession().catch(() => {})
  await followProfile()
})

let pageLive = null

let routing = 0

/** Up to 1.5 s for a page to replace its loading placeholders with data, before it is shown. */
async function settled(fragment) {
  for (let i = 0; i < 30 && fragment.querySelector('.skeleton'); i++) await new Promise(r => setTimeout(r, 50))
}

async function route() {
  const mine = ++routing
  const path = location.pathname
  if (state.setupNeeded && path !== '/setup') return navigate('/setup', { replace: true })
  // Set up already: an old link or the browser's autocomplete must not show the first-run form again.
  if (!state.setupNeeded && path === '/setup') return navigate('/', { replace: true })
  // Already signed in: the sign-in and registration forms have nothing to do, go where the person was headed.
  const signInPages = ['/login', '/register']
  if (state.session && signInPages.includes(path)) {
    const next = new URLSearchParams(location.search).get('next')
    const safe = next?.startsWith('/') && !next.startsWith('//') && !signInPages.includes(next.split('?')[0])
    return navigate(safe ? next : '/', { replace: true })
  }
  const found = match(path) ?? { page: 'notfound', params: {}, open: true }
  if (!found.open && !state.session) return navigate(`/login?next=${encodeURIComponent(path + location.search)}`, { replace: true })
  if (found.admin && !state.session.user.isAdmin) return navigate('/', { replace: true })
  if (state.session && !state.workspaces) await loadSideWorkspaces()
  if (state.session && !state.sshPending) await loadSshPending()
  pageLive?.()
  pageLive = null
  const ctx = {
    /** Reloads part of the page when one of `topics` changes anywhere (another tab, a PC, another device). */
    live: (topics, reload) => {
      const before = pageLive
      const off = onLive(topics, reload)
      pageLive = () => {
        before?.()
        off()
      }
    },
    params: found.params,
    query: new URLSearchParams(location.search),
    settings: state.settings,
    session: state.session,
    navigate,
    refreshSession,
    reloadSettings: async () => (state.settings = await get('/api/public')),
    /** A message shown above the next page drawn (a save that redraws the page keeps its confirmation). */
    flash: (text, kind = 'ok') => (state.flash = { text, kind }),
  }
  let fragment
  try {
    const module = await import(`./pages/${found.page}.js`)
    fragment = await module.default(ctx)
  } catch (error) {
    console.error(error)
    fragment = html`<div class="page page--narrow"><div class="alert alert--error" role="alert">${t('error.page')}</div></div>`
  }
  if (!(fragment instanceof Element)) {
    const box = document.createElement('div')
    box.append(fragment)
    fragment = box
  }
  if (state.flash) {
    const note = alertBox(state.flash.text, state.flash.kind).firstElementChild
    note.classList.add('flash')
    fragment.prepend(note)
    state.flash = null
    setTimeout(() => note.remove(), 5000)
  }
  await settled(fragment)
  if (mine !== routing) return // another navigation started meanwhile: it draws its own page
  const samePage = currentPage?.dataset.path === path
  const scroll = scrollY
  fragment.dataset.path = path
  currentPage = fragment
  renderShell(fragment)
  // Back or forward: where that page was left (its data may still be coming in: wait for the room, 2 s at most).
  const back = arriving
  arriving = null
  scrollTo(0, samePage ? scroll : back ?? 0)
  if (back) for (let i = 0; i < 40 && scrollY < back - 2 && document.documentElement.scrollHeight - innerHeight < back; i++) {
    await new Promise(r => setTimeout(r, 50))
    scrollTo(0, back)
  }
  document.title = state.settings.siteName
  brandIcons()
}

// The tab and home-screen icons follow the site's logo; Tail's own (sized for each use) while the logo is Tail's.
const DEFAULT_LOGO = '/img/tail.svg'
const tailIcons = [...document.querySelectorAll('link[rel~="icon"], link[rel="apple-touch-icon"]')].map(l => [l, l.getAttribute('href'), l.getAttribute('type')])
function brandIcons() {
  const logo = state.settings.logo
  for (const [link, href, type] of tailIcons) {
    const own = logo && logo !== DEFAULT_LOGO
    const want = own ? logo : href
    if (link.getAttribute('href') === want) continue
    link.setAttribute('href', want)
    if (own) link.removeAttribute('type') // the uploaded logo may be PNG, SVG or WebP: the browser reads the file
    else if (type) link.setAttribute('type', type)
  }
}

document.addEventListener('click', event => {
  const link = event.target.closest('a[data-link]')
  if (!link || event.metaKey || event.ctrlKey || event.shiftKey || link.target) return
  event.preventDefault()
  navigate(link.getAttribute('href'))
})
// Each page remembers where it was scrolled, in its own history entry, for the back and forward buttons.
history.scrollRestoration = 'manual'
let arriving = null
let saving = 0
addEventListener('scroll', () => {
  clearTimeout(saving)
  const at = location.href
  saving = setTimeout(() => location.href === at && history.replaceState({ ...history.state, scroll: scrollY }, ''), 200)
})
window.addEventListener('popstate', () => {
  // Read now: a save still pending from the page being left would land on this entry.
  clearTimeout(saving)
  arriving = history.state?.scroll ?? 0
  route()
})

async function boot() {
  applyTheme(storedTheme())
  const [settings, setup] = await Promise.all([get('/api/public'), get('/api/setup')])
  state.settings = settings
  state.setupNeeded = setup.needed
  if (!setup.needed) await refreshSession()
  if (state.session?.user.theme) applyTheme(state.session.user.theme)
  await loadLanguage(pickLanguage(state.session?.user, settings))
  await route()
}

boot().catch(error => {
  console.error(error)
  document.body.textContent = 'The Tail Server is not reachable.'
})

export { state }
