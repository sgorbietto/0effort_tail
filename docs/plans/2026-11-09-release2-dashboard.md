# Release 2: workspace pages, trash, dashboard actions (copy and remote) — Plan

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:executing-plans (native). Steps use `- [ ]`.

**Goal:** sections 6–7 of `docs/specs/2026-11-09-workspaces-dashboard-design.md`, plus the user actions menu fix.

## Global Constraints

- Nothing on a PC is ever deleted because of the dashboard; a removed workspace only unmaps the folder.
- The server never sees a remote command in clear: AES-GCM under HKDF(K, "tail commands v1"), 2-minute expiry,
  one use, bound to device and workspace; results are plain status lines.
- Remote commands only to a device with a live listener for that workspace (polled within the last 70 s).
- Purging a trashed workspace's snapshots needs the key: done by the owner's next device, never by the server.
- Device side: no npm dependencies; `windowsHide: true`; hooks exit 0.

## Review Focus

- A command replayed, expired, for another device or workspace, or tampered: refused by the PC.
- A trashed workspace's PC: unmapped once, files untouched; restoring it from the trash works again on that PC
  with `/tail take --id`.
- A user without `workspace.trash` cannot list or restore their trash; admins can for anyone.
- A take/restore command arriving mid-turn waits for the turn to end.
- Copy mode never needs the passphrase; remote mode asks once per tab.

---

### Task 0: users page actions in a modal (done on this branch)

### Task 1: Trash and purge (server + device)
`workspaces.deleted_at`, `status` (`active|trashed|purging`), `DELETE /api/workspaces/:id` (browser: owner or
admin), `GET /api/trash` (own, needs `workspace.trash`; admin: all with owner), `POST /api/trash/:id/restore`;
device API on a trashed workspace → 410 `workspace_deleted`; hourly purge after 7 days → `purging` + a maintenance
row `{all: true}` (30 days); `GET /api/me` lists `purges`; session start runs them detached (forget every
snapshot tagged `ws:<id>`, prune, done → rows deleted). Client: a 410 unmaps the folder and leaves one notice.
Tests: trash/restore permissions, 410 + unmap, purge flow with a real restic.

### Task 2: Workspace page and home
Browser API `GET /api/me/workspaces/:id` (details, versions with label/usage summary, devices that used it,
reachable listeners). Pages: home cards with ID + link; `/w/:code` with history (filter: restore points), devices,
actions, delete; `/trash`. Live topics. Browser check with Playwright.

### Task 3: Dashboard actions, copy mode
Setting `actions: 'copy' | 'remote'` (setup wizard + Settings, default copy). Copy mode: each action shows the full
`/tail …` command with ID and version, with copy button.

### Task 4: Remote mode
Device listener (`client/listen.js`) started detached at session start, ends with the session (marker file
removed at SessionEnd, 12 h cap); long poll `GET /api/devices/me/commands?workspace=` (50 s); busy marker set by the
prompt hook and cleared at Stop; executes `cli.js` take/release/restore/point in the folder; `POST` result.
Browser: passphrase once per tab (K in memory), seals `{action, args, workspace, device, nonce, exp}`; server
stores and relays. Tests: crypto round trip and every refusal; end-to-end with a listener process.

### Task 5: Release
README, plugin 0.4.0, full suite, deploy, update this PC, final review, fixes, merge.
