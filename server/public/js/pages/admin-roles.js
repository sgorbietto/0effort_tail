// Roles: permissions and limits; the Global admin role is fixed and shown read-only.

import { del, get, post, put } from '../api.js'
import { html, render } from '../html.js'
import { t } from '../i18n.js'
import { alertBox, icon } from '../icons.js'
import { errorText } from '../ui.js'
import { adminTabs } from './admin-users.js'

const GROUPS = [
  ['history', ['history.restore_old', 'history.prune', 'history.retention']],
  ['workspaces', ['workspace.trash', 'workspace.purge']],
  ['signin', ['login.password', 'login.passkey', 'login.github', 'login.google', 'login.oidc', 'login.require_2fa']],
  ['remote', ['remote.sessions']],
  ['ssh', ['ssh.access']],
]
const GB = 1024 ** 3

export default function adminRoles() {
  const root = html`
    <div class="page">
      <div class="page-head"><div><h1>${t('admin.roles')}</h1><p>${t('admin.rolesHint')}</p></div>${adminTabs('/admin/roles')}</div>
      <div data-roles><div class="grid"><div class="skeleton"></div><div class="skeleton"></div></div></div>
    </div>`.firstElementChild
  load(root)
  return root
}

async function load(root) {
  let roles
  try {
    roles = await get('/api/roles')
  } catch (error) {
    render(root.querySelector('[data-roles]'), alertBox(errorText(error)))
    return
  }
  const reload = () => load(root)
  render(root.querySelector('[data-roles]'), html`
    <div class="stack">
      <div><button class="btn btn--primary" type="button" @click=${() => edit(root, null, reload)}>${icon('plus')}${t('admin.newRole')}</button></div>
      <div data-editor></div>
      <div class="grid">${roles.map(r => html`
        <article class="card">
          <h2>${r.name}</h2>
          <p class="small muted">${t('admin.roleUsers', { n: r.users })}</p>
          <p class="small">${r.fixed ? t('admin.everything') : t('admin.limitsLine', {
            ws: r.limits.max_workspaces ?? '∞', dev: r.limits.max_devices ?? '∞',
            gb: r.limits.max_storage_bytes == null ? '∞' : Math.round(r.limits.max_storage_bytes / GB) })}</p>
          ${r.fixed ? html`<p class="small muted">${t('admin.fixed')}</p>` : html`<div class="cluster">
            <button class="btn" type="button" @click=${() => edit(root, r, reload)}>${t('admin.edit')}</button>
            <button class="btn btn--quiet btn--danger" type="button" @click=${async e => {
              try { await del(`/api/roles/${r.id}`); reload() } catch (error) { e.currentTarget.after(alertBox(errorText(error))) }
            }}>${t('admin.delete')}</button></div>`}
        </article>`)}</div>
    </div>`)
}

function edit(root, role, reload) {
  const has = p => role?.permissions.includes(p) ?? !['login.require_2fa', 'remote.sessions', 'ssh.access'].includes(p)
  const limit = (name, scale = 1) => (role?.limits[name] == null ? '' : String(Math.round(role.limits[name] / scale)))
  const form = html`
    <form class="card" novalidate>
      <h2>${role ? t('admin.editRole', { name: role.name }) : t('admin.newRole')}</h2>
      <div class="field"><label for="role-name">${t('profile.name')}</label><input class="input" id="role-name" name="name" value=${role?.name ?? ''} required maxlength="64"></div>
      ${GROUPS.map(([group, perms]) => html`<fieldset class="stack"><legend class="label">${t(`admin.group.${group}`)}</legend>
        ${perms.map(p => html`<label class="check"><input type="checkbox" name="perm" value=${p} ?checked=${has(p)}>${t(`perm.${p}`)}</label>`)}
        ${group === 'ssh' ? html`<div data-ssh-warning ?hidden=${!has('ssh.access')}>${alertBox(t('perm.ssh.warning'))}</div>` : null}</fieldset>`)}
      <fieldset class="split"><legend class="label">${t('admin.limits')}</legend>
        <div class="field"><label for="l-ws">${t('admin.maxWorkspaces')}</label><input class="input" id="l-ws" name="max_workspaces" type="number" min="0" value=${limit('max_workspaces')} placeholder="∞"></div>
        <div class="field"><label for="l-dev">${t('admin.maxDevices')}</label><input class="input" id="l-dev" name="max_devices" type="number" min="0" value=${limit('max_devices')} placeholder="∞"></div>
        <div class="field"><label for="l-gb">${t('admin.maxStorage')}</label><input class="input" id="l-gb" name="max_storage_gb" type="number" min="0" value=${limit('max_storage_bytes', GB)} placeholder="∞"></div>
      </fieldset>
      <fieldset class="split"><legend class="label">${t('admin.remoteLimits')}</legend>
        <div class="field"><label for="l-rs">${t('admin.remoteSessions')}</label><input class="input" id="l-rs" name="remote_max_sessions" type="number" min="0" value=${limit('remote_max_sessions')} placeholder="∞"></div>
        <div class="field"><label for="l-rc">${t('admin.remoteVcpu')}</label><input class="input" id="l-rc" name="remote_max_vcpu" type="number" min="0" value=${limit('remote_max_vcpu')} placeholder="∞"></div>
        <div class="field"><label for="l-rr">${t('admin.remoteRam')}</label><input class="input" id="l-rr" name="remote_max_ram_gb" type="number" min="0" step="0.5" value=${limit('remote_max_ram_mb', 1024)} placeholder="∞"></div>
        <div class="field"><label for="l-ri">${t('admin.remoteIdle')}</label><input class="input" id="l-ri" name="remote_idle_minutes" type="number" min="1" value=${limit('remote_idle_minutes')} placeholder="30"></div>
      </fieldset>
      <p class="small muted">${t('admin.emptyNoLimit')}</p>
      <div data-errors></div>
      <div class="cluster"><button class="btn btn--primary" type="submit">${t('admin.save')}</button><button class="btn" type="button" data-cancel>${t('common.cancel')}</button></div>
    </form>`.firstElementChild
  form.querySelector('[data-cancel]').addEventListener('click', () => form.remove())
  form.querySelector('input[value="ssh.access"]').addEventListener('change', event => (form.querySelector('[data-ssh-warning]').hidden = !event.target.checked))
  form.addEventListener('submit', async event => {
    event.preventDefault()
    const data = new FormData(form)
    const number = v => (v === '' ? null : Number(v))
    const gb = number(data.get('max_storage_gb'))
    const body = {
      name: data.get('name'),
      permissions: data.getAll('perm'),
      limits: {
        max_workspaces: number(data.get('max_workspaces')),
        max_devices: number(data.get('max_devices')),
        max_storage_bytes: gb === null ? null : gb * GB,
        remote_max_sessions: number(data.get('remote_max_sessions')),
        remote_max_vcpu: number(data.get('remote_max_vcpu')),
        remote_max_ram_mb: data.get('remote_max_ram_gb') === '' ? null : Math.round(Number(data.get('remote_max_ram_gb')) * 1024),
        remote_idle_minutes: number(data.get('remote_idle_minutes')),
      },
    }
    try {
      if (role) await put(`/api/roles/${role.id}`, body)
      else await post('/api/roles', body)
      reload()
    } catch (error) {
      form.querySelector('[data-errors]').replaceChildren(alertBox(errorText(error)))
    }
  })
  render(root.querySelector('[data-editor]'), form)
  form.querySelector('#role-name').focus()
}
