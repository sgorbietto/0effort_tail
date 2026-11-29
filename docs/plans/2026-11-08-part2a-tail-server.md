# Part 2a — Tail Server Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A Tail Server someone installs with `docker compose up -d`, sets up in the browser, opens to invited people with password + 2FA, passkeys or GitHub/Google/OIDC, and uses to create the encryption passphrase and link PCs — in English or Italian, light or dark, from phone to desktop.

**Architecture:** The part-1 `node:http` + `node:sqlite` server grows auth, users/roles, settings and static serving, split one module per concern under `server/src/`. The browser app is plain HTML/CSS/ES modules under `server/public/` (no build), styled from Hallmark's app-scope scaffold with the approved Neumorphism tokens. The container runs the server, which supervises the two rest-servers.

**Tech Stack:** Node 24 (image) / ≥22.13 (dev), `node:sqlite`, `node:crypto` (scrypt, TOTP, AES-GCM), `@simplewebauthn/server@13.3.3`, `openid-client@6.8.9`, WebCrypto in the browser, Hallmark (`~/.claude/skills/hallmark`) for the UI floor and lint, Docker.

**Spec:** `docs/specs/2026-11-08-tail-server-2a-design.md` (built on `docs/specs/2026-11-07-sync-design.md`)

## Global Constraints

- Server dependencies live in `server/package.json` (only `@simplewebauthn/server` and `openid-client`); the root `package.json` stays dependency-free (the plugin installer of part 3 installs from the repo root). CI runs `npm ci --prefix server` before `npm test`.
- Git: author `sgorbietto` only; no `Co-Authored-By`, no mention of Claude; never `--no-verify`.
- UI copy in English and Italian only (`server/public/i18n/en.json`, `it.json`); every string through `t(key)`.
- Branding defaults (all configurable, removable): site name `tail`; logo `server/public/img/tail.svg` (new, from the mockup mark); crafted-with text `crafted with`, name `0effort`, logo `server/public/img/0effort.png` (the 0effort frog), no link.
- Approved look (mockup): light `#E7EAF0`/text `#262B36`/muted `#566070`, dark `#23262B`/`#E6E8EC`/`#A7AEBA`, accent default `#4C5FD5`, raised/inset/small shadows as in the mockup; Space Grotesk headings, Inter body, JetBrains Mono for codes.
- Hallmark app-screen rules: tokens at `:root` (no literal colour or font past the token block); `:focus-visible` on every control; `prefers-reduced-motion` fallback; no tracked-capitals labels, no eyebrows, no decorative status dots, no middle-dot meta strings; `overflow-x: clip` on html and body; top-bar shell collapsing to a menu under 60rem; controls 32–40px with 44px hit target; type ratio 1.2; every data region has loading, empty, error and full states; stamp line first in `app.css`; `node ~/.claude/skills/hallmark/scripts/sloplint.mjs <files> --scope app --render` clean before a UI task is done.
- Security values from the spec: password ≥ 12 chars, scrypt; lockout 15 min after 5 failures per user; TOTP RFC 6238 30 s / 6 digits / ±1 window, 10 single-use backup codes; session cookie `tail_session` HttpOnly, SameSite=Lax, Secure on https, 12 h sliding; CSRF double submit `tail_csrf` cookie + `X-CSRF-Token` on every mutating browser route (part-1 ones included); invites 7 days, password reset links 24 h, user deletion purge after 7 days; first-run code 12 chars printed to the log; branding uploads PNG/SVG/WebP ≤ 512 KB, SVG served with `Content-Security-Policy: sandbox`.
- CSP for the app: `default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`, plus `nosniff`, `Referrer-Policy: same-origin`, HSTS when the public URL is https.
- Default roles: `Global admin` (fixed, everything, no limits, never removed from the last active admin) and `User` (max_workspaces 5, max_devices 3, max_storage_bytes 10 GiB, all `history.*`, all `login.*`, `login.require_2fa` off).

## Review Focus

1. **Browser routes without CSRF** — any mutating session route (including part 1's `/api/pairings`, `/api/pair/:id/approve`, `/api/vault`, `/api/workspaces/:id/maintenance`) must answer 403 without a matching `X-CSRF-Token`. Test in Task 3 iterates every registered browser route.
2. **Locking out the last admin** — demoting, disabling or deleting the last active Global admin (themselves included) is refused with 409 `last_admin`. Test in Task 7.
3. **External identity takeover** — an OIDC/GitHub callback with an unknown identity never creates or links an account; linking only from a signed-in session; `state` bound to a cookie set at start. Test in Task 10.
4. **Setup after setup** — once an admin exists, every setup route answers 409 `already_set_up`, and a wrong first-run code never creates anything. Test in Task 4.
5. **User text and uploads in the page** — usernames, device and workspace names, branding name with `<script>`/quotes render as text; an uploaded SVG with script is served sandboxed, never inline. Tests in Tasks 11 and 12.

---

### Task 1: Server package, schema, settings

**Files:**
- Create: `server/package.json` (`"type":"module"`, deps pinned exactly), `server/src/settings.js`, `server/src/secret.js`
- Modify: `server/src/db.js`, `.github/workflows/test.yml` (add `npm ci --prefix server`), `.gitignore` (`server/node_modules/`)
- Test: `test/server/settings.test.js`

**Interfaces — Produces:**
- `openDb(path)` also creates: `users` new columns `password_hash, totp_secret, backup_codes, role_id, status ('active'|'pending'|'disabled'|'deleted'), deleted_at, language, last_login, failed_logins, locked_until` (added with `ALTER TABLE` only when `PRAGMA table_info` lacks them); tables `roles(id, name, fixed, permissions JSON, limits JSON)`, `identities(provider, subject, user_id, PRIMARY KEY(provider, subject))`, `passkeys(id, user_id, public_key, counter, transports, name, created_at)`, `invites(token_hash, role_id, created_by, expires_at, used_at)`, `password_resets(token_hash, user_id, expires_at, used_at)`, `settings(key PRIMARY KEY, value JSON)`, `setup(code_hash, created_at)`; `sessions` gains `csrf, pending_2fa INTEGER DEFAULT 0, last_seen`.
- `getSettings(db): Settings` / `putSettings(db, partial)` with defaults `{ siteName:'tail', logo:'/img/tail.svg', crafted:{ text:'crafted with', name:'0effort', logo:'/img/0effort.png', link:'' }, language:'en', entry:'invite', methods:{ password:true, passkey:true, github:null, google:null, oidc:null }, sync:{ mode:'claude-untracked', excludes: DEFAULT_EXCLUDED }, publicUrl:'' }` (`github/google/oidc` = `null` or `{ clientId, clientSecret, issuer? }`).
- `serverKey(dataDir): Buffer` (32 bytes in `<dataDir>/server.key`, created 0o600 once); `seal(key, text): string`, `unseal(key, sealed): string` (AES-256-GCM, for TOTP secrets and provider client secrets).

- [ ] **Step 1: Failing tests:** `openDb` twice on the same file keeps data (idempotent migration on a db created by the part-1 schema); `getSettings` on an empty db equals the defaults; `putSettings(db, { siteName: 'x' })` keeps every other default; `unseal(k, seal(k, 's')) === 's'` and a tampered string throws.
- [ ] **Step 2:** `node --test test/server/settings.test.js` → FAIL.
- [ ] **Step 3:** Implement; `npm install --prefix server --save-exact @simplewebauthn/server@13.3.3 openid-client@6.8.9` (commit `server/package-lock.json`).
- [ ] **Step 4:** Run → PASS; `npm test` still green.
- [ ] **Step 5:** Commit `feat: server package, schema for accounts, settings`.

### Task 2: Passwords, TOTP, backup codes

**Files:** Create `server/src/passwords.js`, `server/src/totp.js`; Test `test/server/credentials.test.js`

**Interfaces — Produces:** `hashPassword(pw): Promise<string>` (`scrypt$N$r$p$salt$hash`, N=2^15 r=8 p=1), `verifyPassword(pw, stored): Promise<boolean>` (timing-safe), `passwordProblem(pw): string|null` (`'too_short'` under 12); `newTotpSecret(): string` (base32, 20 bytes), `totp(secret, ms): string`, `verifyTotp(secret, code, ms): boolean` (±1 step), `otpauthUrl(secret, account, issuer): string`; `newBackupCodes(): {codes: string[], hashes: string[]}` (10 × `XXXXX-XXXXX` from the code alphabet), `useBackupCode(hashes, code): string[]|null` (remaining hashes or null).

- [ ] **Step 1: Failing tests:** RFC 6238 SHA-1 vectors (secret `12345678901234567890`, T=59 s → `287082`, 1111111109 → `081804`, 1111111111 → `050471`, 1234567890 → `005924`, 2000000000 → `279037`, using the last 6 digits of the 8-digit vectors); a code from the previous and next step verifies, two steps away does not; `verifyPassword` true/false; `passwordProblem('short')==='too_short'`; a backup code works once.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement. **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit `feat: password hashing, TOTP and backup codes`.

### Task 3: Sessions, CSRF, roles

**Files:** Create `server/src/roles.js`; Modify `server/src/auth.js`, `server/src/app.js`, `server/src/pairing.js`, `server/src/workspaces.js`; Test `test/server/csrf-roles.test.js`; update part-1 tests that call browser routes to send the CSRF header (`test/helpers/http.js` `client()` reads `tail_csrf` from the cookie jar it is given).

**Interfaces — Produces:**
- `createSession(db, userId, now, { pending2fa = false } = {}): { token, csrf }`; `sessionFromRequest(db, req, now): { userId, csrf, pending2fa }` (401 `login_required`; a session of a non-`active` user is invalid); `deps.session(req)` keeps returning the user id for full sessions; `deps.browser(req)` = session + CSRF check for non-GET (403 `csrf`); `setSessionCookies(res, { token, csrf }, secure)` / `clearSessionCookies(res)`.
- Every mutating browser route uses `deps.browser`. `createApp` exposes `deps.browserRoutes` (list of `METHOD path`) for the test.
- `roles.js`: `seedRoles(db)` (ids `admin`, `user`, values from Global Constraints), `roleOf(db, userId): Role`, `can(db, userId, permission): boolean` (admin: always), `limitOf(db, userId, name): number|null`, `PERMISSIONS` (`history.restore_old`, `history.prune`, `history.retention`, `login.password`, `login.passkey`, `login.github`, `login.google`, `login.oidc`, `login.require_2fa`), `LIMITS` (`max_workspaces`, `max_devices`, `max_storage_bytes`).
- Test helper `userSession(name, { role })` returns `{ userId, cookie, csrf }` and `client()` sends both.

- [ ] **Step 1: Failing tests:** for every entry in `deps.browserRoutes` that is not GET: without `X-CSRF-Token` → 403 `{code:'csrf'}`; with a wrong one → 403; a disabled user's session → 401; `can(admin, anything)` true; `limitOf(user,'max_devices') === 3`; `limitOf(admin,…) === null`.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement. **Step 4:** Run → PASS; full `npm test` green.
- [ ] **Step 5:** Commit `feat: sessions with CSRF, roles and permissions`.

### Task 4: First-run setup and public settings

**Files:** Create `server/src/setup.js`; Modify `server/src/app.js`, `server/src/main.js` (print the code); Test `test/server/setup.test.js`

**Interfaces — Produces (HTTP):**
- `ensureSetupCode(db): string|null` — when no active admin exists, creates (or replaces) a 12-char code, stores its hash, returns it for the log; null otherwise.
- `GET /api/setup` → `{ needed: boolean }`.
- `POST /api/setup` (no session; rate limit 10/min/IP) `{ code, admin: { username, password, language }, settings: Partial<Settings> }` → 201 + session cookies; wrong code 403 `bad_code`; any call once an admin exists 409 `already_set_up`; weak password 422 `too_short`; username `^[a-z0-9][a-z0-9._-]{2,31}$` else 422 `bad_username`.
- `GET /api/public` (no session) → `{ siteName, logo, crafted, languages:['en','it'], language, entry, methods: {password, passkey, github, google, oidc} as booleans, publicUrl }` — never client secrets.
- `GET/PUT /api/settings` (admin, browser) → full settings with provider secrets replaced by `'••••'` on GET; `PUT` keeps a secret whose value is `'••••'`.

- [ ] **Step 1: Failing tests:** setup needed → wrong code 403 and no user → right code 201, admin is `Global admin`, session works → second POST 409 `already_set_up` → `GET /api/setup` `{needed:false}`; `/api/public` has no `clientSecret` anywhere (JSON string search); settings PUT by a non-admin 403.
- [ ] **Step 2–4:** FAIL → implement → PASS.
- [ ] **Step 5:** Commit `feat: first-run setup and instance settings`.

### Task 5: Password sign-in, 2FA, profile basics

**Files:** Create `server/src/login.js`, `server/src/profile.js`; Test `test/server/login.test.js`

**Interfaces — Produces (HTTP):**
- `POST /api/login` `{ username, password }` → 200 `{ next: 'done' | '2fa' | 'setup_2fa' }` + cookies (pending session for `2fa`/`setup_2fa`); wrong → 401 `bad_login` (same for unknown user); the password method is always open to a Global admin, whatever `settings.methods.password` says; 5th failure locks 15 min → 423 `locked` with `until`; method not allowed by role → 403 `method_not_allowed`; per-IP limit 20/min.
- `POST /api/login/2fa` `{ code }` (pending session) → `{ next:'done' }`, upgrades the session; a backup code works once.
- `POST /api/logout`; `GET /api/session` → `{ user: { id, username, language, role, permissions, isAdmin }, csrf }` (full session) — replaces the part-1 `{ user_id }` shape; part-1 tests updated.
- Profile (browser): `PUT /api/profile/password` `{ current, next }`; `POST /api/profile/2fa/start` → `{ secret, otpauth }`; `POST /api/profile/2fa/confirm` `{ code }` → `{ backupCodes }`; `DELETE /api/profile/2fa` `{ password }` (refused 409 `2fa_required` when the role requires it); `PUT /api/profile/language` `{ language: 'en'|'it' }`.

- [ ] **Step 1: Failing tests:** password login; wrong password ×5 → 423 and the right password is refused until `advance(15 min)`; 2FA flow with `totp(secret, now)`; pending session cannot call `/api/session` (401) nor browser routes; backup code once; role requiring 2FA → `setup_2fa` then confirm; logout invalidates the cookie.
- [ ] **Step 2–4:** FAIL → implement → PASS.
- [ ] **Step 5:** Commit `feat: password sign-in, two-factor and profile`.

### Task 6: Invites, registration, password resets

**Files:** Create `server/src/invites.js`; Test `test/server/invites.test.js`

**Interfaces — Produces (HTTP):**
- Admin (browser): `POST /api/invites` `{ role }` → 201 `{ url }` (`<publicUrl>/invite/<token>`, 7 days); `GET /api/invites` (pending ones, no tokens); `DELETE /api/invites/:id`.
- Public: `GET /api/invites/:token` → `{ role, valid }`; `POST /api/invites/:token` `{ username, password, language }` → 201 + session (one use; expired/used 410 `invite_gone`).
- Registration (only when `settings.entry === 'invite+register'`, else 404): `POST /api/register` `{ username, password, message }` → 202 `{ status:'pending' }`; admin `GET /api/registrations`, `POST /api/registrations/:userId/approve` `{ role }`, `DELETE /api/registrations/:userId`.
- Admin `POST /api/users/:id/password-reset` → `{ url }` (24 h); public `POST /api/password-reset/:token` `{ password }` → 204 (clears lockout; one use).

- [ ] **Step 1: Failing tests:** invite used twice → second 410; expired after `advance(7 d)`; username taken 409 `username_taken`; registration closed → 404; registration → the pending user's login answers 403 `pending` → approve → login works; reset link once.
- [ ] **Step 2–4:** FAIL → implement → PASS.
- [ ] **Step 5:** Commit `feat: invites, registration and password resets`.

### Task 7: User and role administration

**Files:** Create `server/src/admin.js`; Test `test/server/admin.test.js`

**Interfaces — Produces (HTTP, admin + browser):**
- `GET /api/users` → `[{ id, username, role, status, lastLogin, storageBytes, workspaces, devices }]` (`storageBytes` = size of `<resticData>/<userId>`, cached 60 s).
- `PUT /api/users/:id` `{ role?, status?: 'active'|'disabled' }`; `POST /api/users/:id/reset-2fa`; `DELETE /api/users/:id` → status `deleted`, `deleted_at`, sessions and devices revoked.
- `purgeDeleted(db, resticData, now)` — users deleted more than 7 days ago: rows (sessions, devices, identities, passkeys, workspaces, versions, locks, maintenance, vault) and `<resticData>/<userId>` removed; called at start and hourly by `main.js`.
- `GET/POST /api/roles`, `PUT/DELETE /api/roles/:id` (`admin` role fixed: 409 `fixed_role`; delete a role in use 409 `role_in_use`); body `{ name, permissions: string[], limits: {max_workspaces, max_devices, max_storage_bytes} }` validated against `PERMISSIONS`/`LIMITS`.
- Last active admin: demote, disable or delete → 409 `last_admin` (themselves included).

- [ ] **Step 1: Failing tests:** list with counts; last-admin cases (demote self, disable self, delete self) all 409; with two admins it works; delete → login 401 → `purgeDeleted(now+7d+1)` removes rows and the repo dir; fixed role cannot be edited; role in use cannot be deleted.
- [ ] **Step 2–4:** FAIL → implement → PASS.
- [ ] **Step 5:** Commit `feat: user and role administration`.

### Task 8: Limits and permissions where they bite

**Files:** Modify `server/src/pairing.js`, `server/src/workspaces.js`, `server/src/restic-proxy.js`; Test `test/server/limits.test.js`

**Interfaces — Produces:** approval with `devices ≥ max_devices` → 409 `device_limit`; `POST /api/workspaces` with `workspaces ≥ max_workspaces` → 409 `workspace_limit`; proxy `POST` when repo size ≥ `max_storage_bytes` → 507 `storage_full` (size via the Task 7 cache); `GET versions/:seq` other than latest without `history.restore_old` → 403 `permission_denied`; maintenance request without `history.prune` → 403. Admin unaffected.

- [ ] **Step 1: Failing tests:** each limit at its boundary (n−1 allowed, n refused) with a custom role; storage with a 1-byte limit after one backup (real restic, `withRestic`); admin passes all.
- [ ] **Step 2–4:** FAIL → implement → PASS.
- [ ] **Step 5:** Commit `feat: role limits and permissions on devices, workspaces, storage and history`.

### Task 9: Passkeys

**Files:** Create `server/src/passkeys.js`; Test `test/server/passkeys.test.js`, `test/helpers/authenticator.js` (software authenticator: P-256 key, `fmt:'none'` attestation, minimal CBOR encoder for maps/byte strings/ints/text)

**Interfaces — Produces (HTTP):** `POST /api/passkeys/register/options` (browser) → WebAuthn options (`rpID` = host of `publicUrl`, `userVerification:'required'`, challenge kept in the session row 5 min); `POST /api/passkeys/register` `{ response, name }` → 201; `GET /api/passkeys`, `PUT /api/passkeys/:id` `{ name }`, `DELETE /api/passkeys/:id` (browser); `POST /api/login/passkey/options` (public, challenge in a short-lived signed cookie `tail_challenge`) and `POST /api/login/passkey` `{ response }` → session (no 2FA step: a passkey with user verification is two factors); counter must grow.

- [ ] **Step 1: Failing tests:** register with the software authenticator → list shows it → sign in with it → session; a reused/lower counter → 401; a credential of another user → 401; role without `login.passkey` → 403.
- [ ] **Step 2–4:** FAIL → implement → PASS.
- [ ] **Step 5:** Commit `feat: passkeys`.

### Task 10: GitHub, Google and OIDC

**Files:** Create `server/src/oidc.js`; Test `test/server/oidc.test.js`, `test/helpers/fake-idp.js` (local discovery + JWKS + token endpoint with an RS256-signed ID token; a fake GitHub with `/login/oauth/access_token` and `/user`)

**Interfaces — Produces (HTTP):** `GET /auth/:provider/start?mode=login|link` (`provider` ∈ `github|google|oidc`; sets `tail_oauth` cookie with state, nonce, PKCE verifier, mode — signed with the server key, 10 min) → 302 to the provider; `GET /auth/:provider/callback` → login mode: known identity → session (2FA step if enabled) → 302 `/`; unknown → 302 `/login?error=account_not_found`; link mode (needs a full session): stores the identity → 302 `/profile?linked=<provider>`; identity linked to another user → 302 `/profile?error=identity_taken`; `DELETE /api/identities/:provider` (browser). Google uses issuer `https://accounts.google.com`; endpoints for GitHub and the issuer are overridable for tests (`deps.providers`). openid-client gets `allowInsecureRequests` only in tests.

- [ ] **Step 1: Failing tests:** unknown identity never creates a user (user count unchanged) and never links; callback with a wrong/missing state → 400; link then login; identity of another user → `identity_taken`; role without `login.github` → `/login?error=method_not_allowed`.
- [ ] **Step 2–4:** FAIL → implement → PASS.
- [ ] **Step 5:** Commit `feat: sign-in and account linking with GitHub, Google and OIDC`.

### Task 11: Static files, security headers, branding uploads

**Files:** Create `server/src/static.js`; Modify `server/src/app.js`; Test `test/server/static.test.js`

**Interfaces — Produces:** files under `server/public/` with long cache for `/fonts`,`/img`, `no-cache` for html/js/css; any non-`/api`, non-`/auth`, non-`/restic*` GET without a file → `index.html` (client router); CSP and headers from Global Constraints on every response; `PUT /api/settings/logo?slot=site|crafted` (admin, browser, raw body, `Content-Type` image/png|image/svg+xml|image/webp, ≤ 512 KB) → stored as `<dataDir>/brand/<slot>.<ext>`, served at `/brand/<slot>.<ext>` with `nosniff` and, for SVG, `Content-Security-Policy: sandbox`; `DELETE` resets to the default. Paths with `..` → 400.

- [ ] **Step 1: Failing tests:** `/` and `/profile` return index.html with the CSP header; `/js/../../package.json` → 400 or 404 (never the file); SVG upload served with `sandbox` CSP and `image/svg+xml`; 600 KB → 413; wrong type → 415.
- [ ] **Step 2–4:** FAIL → implement → PASS.
- [ ] **Step 5:** Commit `feat: static app, security headers and brand uploads`.

### Task 12: Browser foundation (Hallmark)

**Files:**
- Create: `server/public/index.html`, `server/public/css/tokens.css`, `server/public/css/base.css` (from `node ~/.claude/skills/hallmark/scripts/theme.mjs scaffold --custom --scope app --dir server/public/css`), `server/public/css/app.css` (stamp + critique line first), `server/public/js/html.js`, `server/public/js/api.js`, `server/public/js/i18n.js`, `server/public/js/app.js` (router + shell), `server/public/i18n/en.json`, `it.json`, `server/public/img/tail.svg`, `server/public/img/0effort.png` (the 0effort frog), `server/public/fonts/*.woff2` + `OFL.txt`
- Test: `test/public/html.test.js`

**Interfaces — Produces:**
- `html\`…\`` tagged template returning a `DocumentFragment`; interpolated strings are text nodes, `html` results nest, arrays flatten, attributes set via `setAttribute` (event attributes `@click=${fn}` bound as listeners; `href`/`src` with `javascript:` refused). `render(target, fragment)`.
- `api(method, path, body?)` → JSON or throws `{status, code}`; adds `X-CSRF-Token` from the `tail_csrf` cookie.
- `t(key, vars?)`, `setLanguage('en'|'it')` (user profile, else `localStorage`, else browser, else `settings.language`).
- Router: `route(path, loadPage)`, History API, `data-link` anchors; shell = top bar (logo, site name, nav, account menu, language switch, theme switch) collapsing under 60rem to a menu button; footer signature "crafted with <logo> <name>" from `/api/public`, hidden when empty.
- `tail.svg`: the mockup mark (rounded square, stroke curl) in `currentColor` + accent token, 24/32/512 viewBoxes usable as favicon.

- [ ] **Step 1: Failing test** `test/public/html.test.js` (`html.js` also exports the DOM-free helpers it uses): `escapeText('<b>"x"</b>') === '&lt;b&gt;&quot;x&quot;&lt;/b&gt;'`, `safeUrl('javascript:alert(1)') === '#'`, `safeUrl(' JavaScript:x') === '#'`, `safeUrl('/profile') === '/profile'`. DOM rendering itself is checked in the Step 4 browser pass (a username `<img src=x onerror=alert(1)>` shows as text).
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement the foundation.
- [ ] **Step 4:** Run → PASS; open the shell in the Playwright MCP browser at 390 and 1280 px, light and dark: top bar collapses, focus rings visible, signature shown; then `node ~/.claude/skills/hallmark/scripts/sloplint.mjs server/public/index.html server/public/css/app.css --scope app --render` → no FAIL (REFLEX fixed or waived in the stamp).
- [ ] **Step 5:** Commit `feat: browser foundation — tokens, shell, i18n, safe templates`.

### Task 13: Setup, sign-in and account pages

**Files:** Create `server/public/js/pages/{setup,login,register,invite,reset}.js`; strings in both dictionaries.

- Setup wizard: 7 steps from the spec with progress, back/next, live branding preview, provider callback URLs to copy; finishes signed in.
- Sign in: username/password, then the 2FA step (code or backup code), passkey button (WebAuthn via `navigator.credentials` with base64url helpers in `js/webauthn.js`), provider buttons only for enabled methods, `?error=` messages, language switch.
- Register (only when open), invite acceptance, password reset — each with its error states.

- [ ] **Step 1:** Playwright MCP walkthrough against a dev server (`TAIL_DB` temp): setup with the logged code → sign out → sign in with password + TOTP (code from `server/src/totp.js` in a node one-liner) → wrong password shows the error → invite accept → register disabled shows nothing. Screens at 390/1280, light/dark.
- [ ] **Step 2:** Fix what the walkthrough shows; `sloplint --scope app --render` on the pages → no FAIL.
- [ ] **Step 3:** Commit `feat: setup, sign-in, invite and reset pages`.

### Task 14: Home, link a PC, approval, profile

**Files:** Create `server/public/js/pages/{home,link,pair,profile}.js`, `server/public/js/vault.js` (uses `/shared/crypto.js`, served from the repo's `shared/` at `/shared/`)

- Home: my workspaces (name, mode, latest version and device, lock holder or free) and my devices (rename via `PUT /api/devices/:id` — add it, browser; revoke via `DELETE /api/devices/:id` — add it, browser, confirm dialog); loading/empty/error/full states.
- Link a PC: no vault → passphrase (≥ 12, strength meter) + recovery code shown once, confirmed by typing its last group; then `POST /api/pairings` → command `npx github:sgorbietto/0effort_tail pair <publicUrl> <code>` with a copy button and the `/tail pair …` variant; polls `GET /api/pairings/:code` and moves to approval when the PC presents itself.
- Approval (`/pair?code=`): as the mockup; passphrase → `openVault` → `sealFor` → approve; wrong passphrase message; device-limit message.
- Profile: password, 2FA on/off with a QR code (vendored `qrcode-generator` by Kazuhiko Arase, MIT, in `server/public/vendor/qrcode.js` with its licence, drawn as SVG) and the secret also shown as text, backup codes shown once, passkeys (add/rename/delete), linked identities (link/unlink), language, change passphrase (current → new, re-wrap), forgot passphrase (recovery code → new passphrase) using `PUT /api/vault` with `If-Match`.
- Server additions for this task: `PUT/DELETE /api/devices/:id` (browser, own devices), `GET /api/me/overview` (browser: workspaces + devices of the user), `PUT /api/vault` replace with `If-Match: <version>` (vault rows gain `version`).

- [ ] **Step 1: Failing API tests** (`test/server/overview.test.js`): overview lists only own items; device rename/revoke own only; vault replace with a stale `If-Match` → 412.
- [ ] **Step 2–4:** FAIL → implement (API, then pages) → PASS.
- [ ] **Step 5:** Playwright walkthrough: first passphrase + recovery code → link command shown → a real `node client/cli.js pair <url> <code>` in a temp config dir presents itself → approve in the browser → CLI prints `paired`; home shows the device; revoke it. Screens 390/1280, light/dark; `sloplint` clean.
- [ ] **Step 6:** Commit `feat: home, linking a PC, approval and profile pages`.

### Task 15: Administration and settings pages

**Files:** Create `server/public/js/pages/{admin-users,admin-roles,settings}.js`

- Users: table (username, role, status, last sign-in, storage, workspaces, devices) that becomes a list under 60rem; actions per row (role, disable/enable, reset 2FA, reset-password link, delete with typed-username confirmation); pending invites (create with role → link to copy, revoke); registrations (approve with role / reject) shown only when registration is open.
- Roles: list + editor (name, permission checkboxes grouped history/sign-in, limits with "no limit"), fixed admin role read-only.
- Settings: the wizard's sections as tabs in the URL (`?tab=brand`); logo uploads with preview and reset; provider secrets write-only.

- [ ] **Step 1:** Playwright walkthrough: invite → accept in a second context → appears in users → change role → last-admin refusal message → role editor round-trip → brand change shows in the shell and footer → upload an SVG logo.
- [ ] **Step 2:** Fix; `sloplint --scope app --render` clean.
- [ ] **Step 3:** Commit `feat: administration and settings pages`.

### Task 16: Docker

**Files:** Create `Dockerfile`, `docker-compose.yml`, `.dockerignore`; Modify `server/src/main.js` (supervisor), `README.md` (install), `.github/workflows/test.yml` (docker job)

**Interfaces — Produces:** `main.js` reads `TAIL_DATA` (default `/data`) → db `/data/tail.db`, restic `/data/restic`, brand `/data/brand`; spawns `rest-server --append-only` and `rest-server` on `127.0.0.1` free ports with `--no-auth --path /data/restic`, restarts a crashed one after 1 s; logs `First-run code: XXXXXXXXXXXX` when setup is needed; `GET /healthz` → 200 `ok`. Image: `node:24-alpine`, `npm ci --omit=dev --prefix server`, rest-server via `node scripts/fetch-binaries.js --only rest-server --dir /opt/tail/bin` (add the two flags), user `node`, `VOLUME /data`, `EXPOSE 8080`, `HEALTHCHECK` on `/healthz`. Compose: `ports: ["127.0.0.1:8080:8080"]`, named volume, `restart: unless-stopped`, `TAIL_CLIENT_IP_HEADER` commented example.

- [ ] **Step 1:** CI job (ubuntu): `docker compose up -d --build`, wait for healthy, `curl /api/setup` → `{"needed":true}`, the log contains `First-run code:`.
- [ ] **Step 2:** Implement; local check is CI-only (no Docker on the dev PC) — push and read the job.
- [ ] **Step 3:** README install section (compose, first-run code, reverse proxy note, `TAIL_CLIENT_IP_HEADER` behind Cloudflare).
- [ ] **Step 4:** Commit `feat: Docker image and compose`.
