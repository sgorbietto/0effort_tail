# Remote sessions — design (2026-11-14)

Claude Code on a workspace, driven from the dashboard, running in a container on a runner. Decisions taken with the
owner of the project; what is not here is not done.

## Pieces

| Piece | Where | Does |
|---|---|---|
| Tail Server | `server/src/remote.js` | runners, sessions, limits, relays sealed blobs and chat |
| Runner | `runner/main.js` | registers with a code, long-polls jobs, starts/kills containers, reports how they end |
| Agent | `runner/agent.js` (in the container) | takes the workspace, one `claude -p` per message, a version per turn, ends |
| Image | `runner/Dockerfile` | node:24-bookworm-slim, Claude Code (pinned), git, restic (pinned, checked), Tail client; user `node` |
| Browser | `js/sessions.js`, `js/remote-panel.js`, `pages/session.js`, `pages/settings-remote.js` | seal, start, chat, admin |

## Trust

- The server never holds anything it could open: the start payload (workspace key, Claude token, optional GitHub
  token, workspace id, expiry 10 min, nonce) is sealed in the browser for the runner's X25519 key (`sealFor`), dropped
  from the database once delivered. The runner refuses a payload for another workspace, expired, or seen before.
- The runner's key is the one the admin approved by fingerprint (as PCs are). A server that swapped it would have to
  pass that check; the start form shows the fingerprint too.
- The runner and the container see the workspace and the tokens in clear while the session lives: unavoidable, Claude
  works on them. Said in the settings page before turning the feature on.
- Chat both ways: `sealCommand` under the workspace key; inputs carry the session id, an expiry and a nonce.
- The container's device token is created at delivery, stored hashed, kind `remote` (not a PC: not listed, not counted
  in the PC limit), revoked when the session ends, with its lock.

## Lifecycle

`starting` (created, sealed blob waiting) → delivered to the runner (device token made) → `running` (agent took the
workspace) → `stopping` (owner asked; the inbox says stop, the agent saves and releases) → `ended` / `failed`.
Timeouts: not picked up in 10 min → failed `runner_offline`; not ready 20 min after delivery → `start_timeout`; asked
to stop and still there after 3 min → the runner kills it; a delivered session the runner no longer lists for 90 s →
`container_gone`. Idle: the agent ends after the role's `remote_idle_minutes` (default 30) without messages.

## Limits

Role permission `remote.sessions` (off for the User role); limits `remote_max_sessions`, `remote_max_vcpu`,
`remote_max_ram_mb`, `remote_idle_minutes`. The Global admin has none but still chooses vCPU and RAM. Each runner has
an allotment (vCPU, RAM, sessions) the admin sets; one session per workspace; a workspace locked by a PC needs an
explicit "take it".

## Network

Containers run on the Docker network `tailrun` (bridge `tailrun0`, no inter-container traffic). The host firewall
must let only that bridge out, only to the Internet (rule shown in the settings page). The image is built with
`--network host`, since the default bridge may have no way out.

## Not done (on purpose)

Markdown rendering in the chat, file browsing, several chats per session, sessions on someone else's workspace (the
key is the owner's), private repos without a GitHub token.
