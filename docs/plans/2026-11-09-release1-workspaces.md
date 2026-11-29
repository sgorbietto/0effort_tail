# Release 1: workspace IDs, commands, restore points, Claude environment, live dashboard — Plan

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:executing-plans (native). Steps use `- [ ]`.

**Goal:** sections 1–5 of the spec: IDs, `/tail list|take --id|restore|point`, restore points with the plugin rule
and its narrow permission, plugins/MCP recorded and brought back, live dashboard with theme and language in the
profile.

**Spec:** `docs/specs/2026-11-09-workspaces-dashboard-design.md`

## Global Constraints

- Workspace ID: 8 chars from `ABCDEFGHJKLMNPQRSTUVWXYZ23456789`, unique; accepted in any case wherever `:id` is.
- Device side: no npm dependencies; every child process `windowsHide: true`; hooks exit 0.
- Never record secrets: MCP by **name** only; plugin sources are marketplace names/repos.
- `~/.claude/settings.json`: only our one `permissions.allow` entry is added/replaced; everything else kept.
- Git author `sgorbietto`, no Claude mention in commits.

## Review Focus

- A version pushed by an older plugin (no label, no env) must still restore and list.
- Two pages open on different devices: a change on one reaches the other without reload, and a user never gets
  another user's events (admins excepted).
- `settings.json` missing, empty, or with comments-free JSON written by Claude Code: our edit keeps every other key.
- `restore 12` vs `restore C:\path` vs `restore 12 "C:\a b"`: positional parsing.
- A transcript-heavy turn with a point created mid-turn: usage still counted once.

---

### Task 1: Workspace IDs (server + migration)
Files: `server/src/db.js`, `server/src/workspaces.js`, `server/src/overview.js`, `shared/protocol.js` (alphabet),
tests `test/server/workspace-code.test.js`.
- [ ] Tests: new workspace has an 8-char code; existing rows get one on open; `GET /api/workspaces/:code` (lower
  case too) works for the owner, 404 for another user; list and overview include `code`.
- [ ] Implement: column `code TEXT`, unique index, fill missing on open; `own()` matches id or upper(code).
- [ ] Commit.

### Task 2: `/tail list`, `take --id`, `restore [--id] [version] [folder]`
Files: `client/cli.js`, `client/tail-args.js` (no change unless needed), tests in `test/client/cli.test.js`.
- [ ] Tests: list shows ID/name/version/lock; take --id in an empty folder maps it, restores latest, holds the
  lock; restore with no args in a mapped folder = latest here; restore with a path only; unknown ID message;
  unmapped folder without --id message.
- [ ] Implement (positional: an all-digits word is the version, anything else the folder). Commit.

### Task 3: Restore points
Files: server `versions.label`, `client/push.js` (`pushNow(job, {label})`), `client/cli.js` (`point`),
`client/hooks/session-start.js` (rule line), `client/permission.js` (allow entry), `scripts/install.js`.
- [ ] Tests: point creates a labelled version even with no change; label returned in version/list APIs;
  permission writer adds/replaces only our entry and keeps other keys (missing file, existing allow list); the
  session-start context carries the rule with the exact command.
- [ ] Implement; commit.

### Task 4: Claude environment (plugins, MCP)
Files: `client/environment.js` (read + apply), `client/push.js`, `client/pull.js`, server `versions.env`.
- [ ] Tests: env read from a fake `CLAUDE_CONFIG_DIR` (settings.json enabledPlugins, plugins/known_marketplaces.json,
  `.claude.json` mcpServers user + project) records names only; restore writes missing plugins into
  `.claude/settings.local.json` merged with existing keys; missing MCP → one notice.
- [ ] Implement; commit.

### Task 5: Live dashboard, theme and language in the profile
Files: `server/src/events.js`, `server/src/app.js` (emit after successful writes, not `/restic`), `/api/events`,
`users.theme` + `PUT /api/profile/theme`, session returns theme; browser `js/live.js`, `app.js`, pages home and
admin-users subscribe.
- [ ] Tests (server): SSE stream delivers `{topic}` to the owner and admins only; heartbeat comment; theme saved
  and returned by `/api/session`.
- [ ] Browser check with Playwright: two pages, a push/approve on one updates the other; theme toggle on one
  applies on the other.
- [ ] Implement; commit.

### Task 6: Release
- [ ] README (commands table, restore points, environment), plugin 0.3.0, full suite, deploy, update this PC's
  plugin, final review, fixes, merge.
