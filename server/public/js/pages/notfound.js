import { html } from '../html.js'
import { t } from '../i18n.js'

export default () => html`
  <div class="page page--narrow">
    <div class="empty"><h1>${t('notfound.title')}</h1><a class="btn" href="/" data-link>${t('notfound.back')}</a></div>
  </div>`
