# Part 3: the 0effort-tail plugin — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The device side of part 1 installs as a Claude Code plugin with one command, alongside ponytail and restic, and sends each turn's usage with its version.

**Architecture:** The repo root is both a marketplace and a plugin (`source: "./"`). Hooks and the `/tail` command call the existing scripts in `client/`. Long work (waiting for pairing, the first upload) runs in detached children that leave notices for the next prompt. Usage is read incrementally from Claude's transcripts by the detached push.

**Tech Stack:** Node ≥ 22.13 ESM, no npm dependencies on the device side, `node:test`, Claude Code 2.1.248 plugin format.

**Spec:** `docs/specs/2026-11-08-plugin-3-design.md` (parent: `docs/specs/2026-11-07-sync-design.md`)

## Global Constraints

- Device side: no npm dependencies; root `package.json` keeps none.
- Plugin `0effort-tail`, marketplace `0effort-tail`, version `0.1.0`, author `sgorbietto`.
- Hooks always exit 0; they never make Claude wait (≤ 15 s timeout, real work detached).
- Every `/tail` answer is one line starting `tail: `.
- Notices name Claude commands: `/tail take`, `/tail restore`, `/tail pair`, `/tail add`.
- Usage body: `{ models: { "<model>": { input, output, cache_write, cache_read } }, turns, active_ms }`; no cost on the device.
- Git authorship `sgorbietto`; no Claude mention or `Co-Authored-By` in commits; never `--no-verify`.
- CI: Windows and Linux, Node 22 and 24.

## Review Focus

- A restored or pre-existing transcript must not be counted as this device's usage (restore and `tail add` set the read position to the end).
- A transcript read while a turn is still being written: the incomplete last line is left for the next read; a message split across two reads is counted once.
- `/tail pair` run twice before approving: the second replaces the first pending pairing, the first waiter exits without writing.
- The installer re-run on a PC that already has everything: no reinstall, straight to pairing.
- Windows paths with spaces in `${CLAUDE_PLUGIN_ROOT}` (`C:\Users\…\.claude\plugins\cache\…`): hooks and `/tail` still start.

---

### Task 1: Plugin manifests, hooks and `/tail`, and the probe

**Files:**
- Create: `.claude-plugin/plugin.json`, `.claude-plugin/marketplace.json`, `hooks/hooks.json`, `commands/tail.md`
- Test: `test/plugin/manifest.test.js`

**Interfaces:**
- Produces: hook commands `node "${CLAUDE_PLUGIN_ROOT}/client/hooks/<session-start|prompt|stop>.js"`; `/tail` runs `node "${CLAUDE_PLUGIN_ROOT}/client/cli.js" $ARGUMENTS`.

- [ ] **Step 1:** Test `the plugin and marketplace manifests name the same plugin and every hook script exists`: parse the three JSON files; `marketplace.name === '0effort-tail'`, `plugins[0].name === plugin.name === '0effort-tail'`, `plugins[0].source === './'`; events `SessionStart`, `UserPromptSubmit`, `Stop`, `SessionEnd` present; each command's script path (after `${CLAUDE_PLUGIN_ROOT}/`) exists; `commands/tail.md` contains `client/cli.js` and `allowed-tools: Bash(node:*)`.
- [ ] **Step 2:** Run `node --test test/plugin/manifest.test.js` → FAIL (files missing).
- [ ] **Step 3:** Write the four files. `commands/tail.md` body: the `` !`node "${CLAUDE_PLUGIN_ROOT}/client/cli.js" $ARGUMENTS` `` line, then "Reply with exactly the line above and nothing else." `argument-hint: status | add | take | release | restore [version] [folder] | pair <server> [code]`.
- [ ] **Step 4:** Test passes; `claude plugin validate .` reports no error.
- [ ] **Step 5 (probe, outside the repo):** in the scratchpad, a marketplace with one plugin whose command runs `node -e` sleeping 30 s, 130 s and 610 s, and a `SessionStart` hook printing `${CLAUDE_PLUGIN_ROOT}`; installed with `claude plugin marketplace add <dir>` and run headless (`claude -p "/probe:wait 130"`). Record: the `!` timeout, whether the plugin root has spaces on this PC, whether the hook ran. Remove the probe marketplace and plugin afterwards. If the timeout is under 10 minutes, Task 4 adds the interrupted-restore line.
- [ ] **Step 6:** Commit `feat: Claude Code plugin manifests, hooks and /tail`.

### Task 2: Usage from transcripts

**Files:**
- Create: `client/usage.js`
- Modify: `client/push.js` (`pushJob` sends `usage`), `client/pull.js` (after a restore: `markRead`), `client/cli.js` (`add`: `markRead`)
- Test: `test/client/usage.test.js`, one case in `test/client/push.test.js`

**Interfaces:**
- Produces: `readUsage(claudeDir: string) → {models, turns, active_ms} | null` (advances the stored positions; null when nothing new or no baseline yet, setting the baseline); `markRead(claudeDir: string) → void` (positions = current sizes of every `*.jsonl` under `claudeDir`, recursive).
- State: `usage.json` in `configDir()` via `writeAtomic`: `{ [claudeDir]: { [relPath]: { bytes, lastId } } }`.

- [ ] **Step 1:** Tests in `usage.test.js` with hand-written JSONL in a tmp claudeDir (`TAIL_CONFIG_DIR` tmp):
  - `first read sets the baseline and counts nothing` → `null`, then appended turn counted.
  - `a split message is counted once`: two `assistant` lines with the same `message.id` and usage `{input_tokens: 10, output_tokens: 5, cache_creation_input_tokens: 2, cache_read_input_tokens: 100}` → `models['claude-opus-5-5']` equals `{input: 10, output: 5, cache_write: 2, cache_read: 100}`.
  - `the same message across two reads is counted once` (`lastId`).
  - `an incomplete last line waits for the next read`; `a malformed line is skipped`.
  - `tool results are not turns`: user lines with `content: [{type: 'tool_result'}]` and `isMeta: true` not counted; a prompt at `T` and last assistant line at `T+4000` → `turns: 1, active_ms: 4000`.
  - `subagent transcripts in subfolders count tokens but not turns`.
  - `markRead skips what is already there`.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement `client/usage.js`. Read each file from `bytes` to the last `\n`; per line `JSON.parse` in try. Turns only from top-level files and lines with `type === 'user'`, not `isMeta`, not `isSidechain`, content not all `tool_result`. `active_ms` per turn: last `assistant` timestamp − prompt timestamp (a read starting mid-turn starts at its first line).
- [ ] **Step 4:** `pushJob` adds `usage: readUsage(job.claudeDir) ?? undefined` to `addVersion`; on a thrown read, `log` and send none. `restoreVersion` (end of a successful swap) and `add` call `markRead(claudeDir)`. Push test `a version carries the turn's usage`: transcript appended after `add`, push, `GET` version → `usage.turns === 1`.
- [ ] **Step 5:** All tests pass. Commit `feat: usage of each turn read from the transcripts`.

### Task 3: Pairing that does not wait inside Claude

**Files:**
- Modify: `client/pair.js` (split), `client/cli.js` (`pair --detach`), notice texts in `client/cli.js`, `client/pull.js`, `client/push.js`, `client/hooks/session-start.js`
- Create: `client/pair-wait.js`
- Test: `test/client/pair.test.js`

**Interfaces:**
- Produces: `present({server, code, name, fetch}) → {base, keys, presented, started}`; `waitApproval(pending, {fetch, sleep}) → {server, name}` (writes key and device; throws `pairing expired: start again`); `pair()` keeps its signature (present then wait).
- `pairing.json` in `configDir()` (0600): `{ id, base, name, keys, presented, started }`; `pair-wait.js <id>` exits without writing when `pairing.json` holds another id.

- [ ] **Step 1:** Tests: `a detached pairing finishes after approval and leaves a notice` (cli `pair <url> --detach` prints one line with `/pair?code=` when no code is given, `takeNotices()` after approval contains `tail: paired with`); `a second /tail pair replaces the first` (first waiter writes nothing); `an expired detached pairing leaves "tail: pairing expired, run /tail pair again"` (short TTL via `TAIL_PAIR_TTL_MS` test env).
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement. With a code: line `tail: approve <name> in the browser page that gave you the code`. Notice texts switch to `/tail …` (Global Constraints).
- [ ] **Step 4:** All client tests pass. Commit `feat: /tail pair waits for approval in the background`.

### Task 4: `/tail add` uploads in the background

**Files:**
- Modify: `client/cli.js` (`add`)
- Test: `test/client/cli.test.js`

- [ ] **Step 1:** Update the add test: answer is `tail: added <name> (<mode>) · first version uploading`, returns in under 3 s, and `waitFor` the workspace's `latest.seq === 1`.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Replace `await drainQueue()` with `spawnDetached('drain.js')`. If Task 1's probe found a `!` timeout under 10 minutes: one sentence in the README saying a very large `take`/`restore` is run in a terminal (`npx github:sgorbietto/0effort_tail restore …` is out of scope; the command is `node "<plugin folder>/client/cli.js" restore`).
- [ ] **Step 4:** Tests pass. Commit `feat: /tail add uploads the first version in the background`.

### Task 5: The git credentials hint

**Files:**
- Create: `client/git-check.js`
- Modify: `client/push.js` (after a successful push, once per workspace)
- Test: `test/client/git-check.test.js`

**Interfaces:**
- Produces: `checkGit(localDir: string, entry) → Promise<'ok' | 'warned' | 'none'>`; result stored as `gitChecked` on the `workspaces.json` entry; no check when already set.

- [ ] **Step 1:** Tests with real git in tmp: `no remote → none, no notice`; `an unreachable origin (file:// to a missing folder) → one notice "tail: git cannot reach origin from this PC — run gh auth login", second push no notice`; `a reachable origin (bare repo in tmp) → ok`.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** `execFile('git', ['ls-remote', '--exit-code', 'origin', 'HEAD'], {cwd, timeout: 10_000, env: {...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never'}})`; exit 2 (empty remote) counts as reachable.
- [ ] **Step 4:** Tests pass. Commit `feat: one hint when git cannot reach origin`.

### Task 6: The installer

**Files:**
- Create: `scripts/install.js`
- Modify: `package.json` (`"bin": { "0effort-tail": "scripts/install.js" }`)
- Test: `test/plugin/install.test.js`

**Interfaces:**
- Consumes: `pair()` (Task 3), `resticBin()`.
- Produces: `install({ argv, claude = 'claude', log = console.log }) → Promise<void>`; marketplace source `process.env.TAIL_MARKETPLACE ?? 'sgorbietto/0effort_tail'` (a local folder for the real run); `claude` calls via `execFile` with `shell: process.platform === 'win32'` (it is `claude.cmd`/`.exe` on Windows).

- [ ] **Step 1:** Tests with a fake `claude` (a Node script on `PATH` that appends its argv to a file and answers `plugin list --json` from a fixture): `nothing installed → marketplace add + install for both, in order, then pairing starts`; `everything installed → no plugin call`; `a failing install stops with its reason and exit 1`; `Node too old` via an injected version → one line and exit 1; `no claude on PATH → "install Claude Code first: https://code.claude.com"`. Pairing stubbed through an injected `pair`.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement; shebang `#!/usr/bin/env node`; `install --yes` flag passed to `claude plugin install` (non-TTY). Usage line when the command is not `pair`.
- [ ] **Step 4:** Tests pass. Commit `feat: one-command installer with ponytail and restic`.

### Task 7: Real run on Windows, README, CI

**Files:**
- Modify: `README.md`, `.github/workflows/test.yml` (add `test/plugin`), `docs/specs/2026-11-08-plugin-3-design.md` (probe results)

- [ ] **Step 1:** Real run on this PC: Tail Server from the repo (`TAIL_DATA` in the scratchpad), first admin, a scratch folder; `node scripts/install.js pair http://localhost:8080 <code>` with the local repo as marketplace (`TAIL_MARKETPLACE` env override pointing at the repo folder, default `sgorbietto/0effort_tail`); approve in the Playwright browser; in the scratch folder `claude -p "/tail add"` then `claude -p "say hi"`; check: version 2 on the server with `usage.turns ≥ 1`, `/tail status` line, the detached push finished after `claude` exited. Then uninstall the local plugin and marketplace, reinstate nothing else (ponytail was already there).
- [ ] **Step 2:** README: Node requirement, installer, `/tail` commands, how usage is measured, uninstall (`claude plugin uninstall 0effort-tail`).
- [ ] **Step 3:** `npm test` all green; push; CI green.
- [ ] **Step 4:** Final review (fresh reviewer on the whole branch), one fix pass with RED→GREEN tests, then the finishing menu.
