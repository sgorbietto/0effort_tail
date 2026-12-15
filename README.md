# 0effort_tail

*craft with 0effort*

**Pick up your Claude Code work on any PC, exactly where you left it.** Tail keeps a workspace — the folder,
Claude's memory and your chats — in sync across your PCs. Every turn is saved as a version, encrypted on the PC,
and stored on **your own** Tail Server.

- **Seamless hand-off.** Open the folder on another PC and Claude starts from the latest version, chats included.
- **Full history.** Every turn is a version. You can name restore points, and Claude makes one by itself before a
  risky change.
- **End-to-end encrypted.** The server stores your workspaces but cannot read them. Only your passphrase (or your
  recovery code) opens the key.
- **Self-hosted dashboard.** Workspaces, PCs, history, usage and cost, invites, roles, passkeys and two-factor.
- **Remote sessions.** You can run Claude on a workspace from the browser (phone included), in a container on a
  machine you choose.
- **SSH without stored keys.** Claude can reach your servers with one-hour certificates that you approve.

Tail is a companion to [ponytail](https://github.com/DietrichGebert/ponytail), which keeps token use low. The
installer adds it too.

## Contents

- [Requirements](#requirements)
- [1. Run a Tail Server](#1-run-a-tail-server)
- [2. Link a PC](#2-link-a-pc)
- [3. Use it](#3-use-it)
- [How it works](#how-it-works)
- [The dashboard](#the-dashboard)
- [Remote sessions](#remote-sessions)
- [SSH access for Claude](#ssh-access-for-claude)
- [The VS Code extension](#the-vs-code-extension)
- [Security](#security)
- [Updating](#updating)
- [Troubleshooting](#troubleshooting)
- [Uninstall](#uninstall)
- [Development](#development)

## Requirements

| Where | What |
|---|---|
| Tail Server | Docker (or a Linux machine with systemd and Node 22.13+), and an **https** address in front of it (a reverse proxy or a tunnel) |
| Each PC | [Claude Code](https://code.claude.com) (terminal or editor extension) and [Node.js](https://nodejs.org) 22.13 or newer. On Windows, [Git for Windows](https://git-scm.com/download/win), which Claude Code uses as its shell |

## 1. Run a Tail Server

```sh
git clone https://github.com/sgorbietto/0effort_tail.git
cd 0effort_tail
docker compose up -d
docker compose logs tail      # shows the first-run code
```

Open `http://localhost:8080`, enter the first-run code and follow the setup. It covers the administrator,
branding, who can join, sign-in methods, sync defaults and the public address. You can change all of it later in
**Settings**.

- The container listens on `127.0.0.1:8080` only. Put it behind a reverse proxy or a tunnel that serves
  **https**. A PC refuses to link to a server over plain http unless the server is on the same machine.
- Behind Cloudflare, set `TAIL_CLIENT_IP_HEADER: cf-connecting-ip` in `docker-compose.yml`, so that rate limits see
  each visitor's own address.
- All data lives in the `tail-data` volume: the database, the encrypted archives and any uploaded logos.
  **Back it up.**
- Without Docker: `deploy/tail-server.service` runs the server as a systemd service, and `deploy/update.sh`
  updates it.
- Locked out (lost password, lost phone, or the only admin is locked)? On the server,
  `docker compose exec tail node server/src/cli.js reset-link <username> --clear-2fa` prints a one-time reset link.

## 2. Link a PC

In the Tail Server, **Link a PC** shows one command with the server address and a one-time code. Run it in a
terminal on the PC:

```sh
npx -y --allow-git=all github:sgorbietto/0effort_tail pair https://tail.example.com AB12CD
```

The command installs whatever is missing: the `0effort-tail` Claude Code plugin, ponytail and restic. Then it waits
for you to approve the PC in the browser with your encryption passphrase. The PC and the approve page show the same
short fingerprint (`ABCD-EFGH`). Approve only when they match.

You don't need to restart your editor: Claude Code sessions that were already open pick up Tail, even if you
installed Node after opening them.

**One install per PC user.** Everything Tail installs lives in the OS user's home (`~/.claude` and
`~/.config/0effort-tail`). Another user of the same PC installs and links their own copy, and the dashboard shows
each one as `PC-NAME · user`.

Prefer to install by hand? Run `claude plugin marketplace add sgorbietto/0effort_tail` and
`claude plugin install 0effort-tail@0effort-tail`, then `/0effort-tail:tail pair <server> <code>` in Claude.

## 3. Use it

Open Claude in a folder and run `/tail add`: the folder becomes a workspace. From then on, every session starts from
the latest version and every turn is saved. On another PC, `/tail take --id <ID>` brings the workspace there.

| Command | What it does |
|---|---|
| `/tail list` | Your workspaces: ID, name, latest version, which PC is using each one |
| `/tail status` | This workspace: latest version, lock, upload queue |
| `/tail add [--mode full\|claude-untracked\|claude]` | Makes this folder a workspace and uploads its first version in the background |
| `/tail take [--id ID]` | Takes the lock and brings in the latest version. In a folder that is not a workspace, `--id` makes it that workspace on this PC: into this folder when it is empty, otherwise into a subfolder named after the workspace |
| `/tail release` | Gives the lock back |
| `/tail restore [--id ID] [version] [folder]` | Restores a version (default: the latest) into a folder (default: this one) |
| `/tail point "why"` | Saves a restore point now: a version with a name |
| `/tail ssh <server> -- <command>` | Runs a command on a server you were given SSH access to |
| `/tail pair <server> [code]` | Links this PC. The approval is awaited in the background |
| `/tail help` | Lists the commands |

Every workspace has an ID of 8 capital letters and digits. You can see it in `/tail list` and in the dashboard. The
quick commands (`list`, `status`, `add`, `release`, `point`, `pair`, `help`) are answered at once, without using a
turn of Claude. A `take` or `restore` that runs longer than two minutes carries on in the background, and Claude
tells you when it is done. Wait for it before working.

## How it works

**Versions and the lock.** Each workspace has a lock that is held by one PC at a time. At the end of every turn the
plugin saves a version in the background. When Claude opens on a PC that is behind, the latest version is restored
first. Any local work is kept as a safety copy before anything is overwritten. A turn made while another PC held the
workspace is also kept as a safety copy, so it never covers the newer work. Safety copies stay for 24 hours.

**What is synced.** Choose a mode per workspace:

| Mode | Syncs |
|---|---|
| `full` | The whole folder, `.git` included, plus Claude's state |
| `claude-untracked` | Claude's state, plus the files git does not track. When restored into an empty folder, the repository is cloned first at that version's commit, with this PC's own git credentials |
| `claude` | Claude's state only: memory, chats, `CLAUDE.md`, `.claude/` |

Claude's state is the folder's `CLAUDE.md` and `.claude/`, plus its memory and chats from `~/.claude/projects`.
A few files are never synced: secrets by name (`.env*`, `*.pem`, `*.key`, `id_*`, `*.p12`, `*.pfx`, `credentials*`,
`.ssh/`, `*.kdbx`) and OS clutter (`desktop.ini`, `Thumbs.db`, `.DS_Store`). `node_modules/`, `.venv/`, `dist/`,
`build/`, `__pycache__/` and `.cache/` are excluded by default, and you can change that.

**Folders.** A workspace can be in a differently named folder on each PC. A workspace folder moved on a PC is
followed, with its chats. At every start Claude is told where the workspace is on this PC, so its notes use paths
relative to the workspace.

**Restore points.** At the start of a session, Claude is told to make a restore point before a risky change
(migrations, wide refactors, mass deletions, rewriting git history, major upgrades). The plugin allows exactly that
one command in `~/.claude/settings.json` and nothing more.

**Plugins and MCP.** Each version records the plugins in use and the names of the MCP servers. A restore on another
PC proposes the missing plugins (Claude Code asks when the folder opens) and names the missing MCP servers. Their
commands and tokens are never copied.

**A chat open in an old window.** A chat that went on on another PC arrives here with the next restore. A window
that already had the chat open still shows the old copy, and writing there would split the chat in two. So
messages in that window are stopped, with the way out, until the chat is opened again (in VS Code: Reload Window,
then pick the chat). After three tries one message goes through, so a window is never stuck.

**A long chat.** Every message sends the whole chat again. Past each 100k tokens of context, the plugin tells you
once that a new chat (`/clear`) would save tokens. It reads the context from the chat's own file, with no Claude
call.

**Usage.** With each version the plugin sends what the turn used, read from Claude's transcripts on the PC: tokens
per model (input, output, cache write, cache read), turns and active time. The server prices it with Anthropic's
list prices, refreshed every day from LiteLLM's public price list (`server/src/prices.js` is the fallback;
`TAIL_PRICES_URL=` set to empty turns the refresh off).

**Ponytail.** Tail carries ponytail's per-folder rows with each version and merges them into each PC's ledger. That
way every PC's board, and the dashboard's **Statistics** pages, show the sessions of all your PCs.

**Git credentials** are never moved. If a workspace's `origin` cannot be reached from a PC, Claude says once to set
up credentials there (for GitHub: `gh auth login`).

## The dashboard

- **Home and workspace pages.** Who is working on each workspace, its history (the turns of one work session are
  grouped, and restore points stand out), the PCs that used it, and the actions. A progress bar shows uploads and
  restores as they happen.
- **Actions.** How actions reach a PC is chosen at setup and in Settings → Sync:
  - **Copy** (default): each action shows the `/tail …` command to paste in Claude.
  - **Remote**: the action is sent to a PC where Claude is open on that workspace. It is sealed in the browser with
    a key derived from your workspace key (your passphrase is asked once per tab). The server relays it but can
    neither read nor forge it. The PC accepts it only for itself, within 2 minutes and only once. Commands that
    change files wait for Claude's current turn to end.
- **Trash.** A deleted workspace stays in the trash for 7 days, then it is removed (its encrypted snapshots are
  removed by the owner's next PC). Nothing on any PC is deleted. *Delete now* skips the wait. A deleted account
  also stays in the trash for 7 days, and an admin can restore it.
- **People and roles.** Invites, optional registration with approval, roles with permissions and limits
  (workspaces, PCs, storage, remote sessions), password with two-factor, passkeys, and GitHub, Google or OpenID
  Connect sign-in.
- **Statistics.** Time, cost and tokens per day, plus ponytail's board for every PC.
- English and Italian, light and dark, from phone to desktop.

## Remote sessions

Claude Code on a workspace from the dashboard, with no PC. Claude works in a container on a **runner** (a machine
with Docker), and you write to it from a chat in the browser. This is off until an admin turns it on in
**Settings → Remote sessions**. A role needs *Start remote Claude sessions* and sets its limits (sessions at once,
vCPU, RAM, idle minutes).

- **Runners connect out** to the Tail Server, so they need no open port and work behind NAT. The admin adds a
  runner with a one-time code and approves it when its key fingerprint matches.
- **Starting.** The browser seals the workspace key and your Claude token (saved in Profile, sealed with your
  passphrase) for that runner's key, so the server relays them without being able to open them. The runner does
  see the workspace in clear while the session runs.
- **The container** is a device of yours for that workspace only. Its token dies with the session. It takes the
  workspace and the lock, and runs Claude Code with your plugins, MCP servers and settings. It saves a version after
  every turn. At the end (you stop it, or the idle time runs out) it saves a last version, gives the lock back and is
  destroyed. Chat messages are sealed with the workspace key both ways.
- **Isolation.** The container runs as an unprivileged user with no capabilities and with CPU, RAM and PID limits.
  It is on its own network (`tailrun`), which must only reach the Internet.

The settings page shows the setup with your code and server address. On the runner's machine (Linux with systemd),
one command at a time, as a user with sudo:

```sh
# 0. Requirements: systemd, Docker, Node 22.13+ installed system-wide (not nvm), git
systemctl --version | head -1; sudo docker version --format 'Docker {{.Server.Version}}'; node --version; git --version
# 1. A user for the runner only, in the docker group; the last line must print Node's version
id tail-runner >/dev/null 2>&1 || sudo useradd --system --create-home --groups docker tail-runner; sudo -H -u tail-runner node --version
# 2. The program
[ -d /opt/0effort_tail ] || { sudo git clone https://github.com/sgorbietto/0effort_tail.git /opt/0effort_tail && sudo chown -R tail-runner: /opt/0effort_tail; }
# 3. Register: prints a fingerprint and waits for the admin to approve the runner with the same fingerprint
cd /opt/0effort_tail && sudo -H -u tail-runner node runner/main.js register https://tail.example.com CODE
# 4. Firewall: containers (network "tailrun", interface tailrun0) must only reach the Internet. With iptables
#    (make it permanent, e.g. iptables-persistent); with nftables see the rule in the settings page
sudo iptables -I DOCKER-USER -i tailrun0 -d 10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,169.254.0.0/16,100.64.0.0/10 -j DROP && sudo iptables -I INPUT -i tailrun0 -j DROP
# 5. The service
sed "s|/usr/bin/node|$(command -v node)|" /opt/0effort_tail/deploy/tail-runner.service | sudo tee /etc/systemd/system/tail-runner.service >/dev/null && sudo systemctl daemon-reload && sudo systemctl enable --now tail-runner
# 6. Check: the first start builds the session image (a few minutes), then it says "running for …"
sudo journalctl -u tail-runner -f
```

Design: [`docs/specs/2026-11-14-remote-sessions-design.md`](docs/specs/2026-11-14-remote-sessions-design.md).

## SSH access for Claude

Claude can reach your servers over SSH with **no lasting key on any PC**. The Tail Server has its own certificate
authority and signs a one-hour certificate for a key the PC makes on the spot. A certificate works only from the IP
that asked for it, and only as the unix user the admin chose. For root, or for a user that can become root, you
approve each certificate with a passkey or your authenticator app. Every certificate is logged.

The admin follows the guide in **Administration → SSH access**:

1. Add the server.
2. Run the command the page shows on the host. It trusts the CA, keeps `authorized_keys` working, and checks `sshd`
   before reloading it.
3. Paste the host key the command prints.
4. Give an access (user, unix user, approval) and run the commands shown for it.

Roles need the permission "Reach servers over SSH", which is off for everyone but the Global admin. Each person then
switches an access on in the workspaces that need it, and Claude runs `/tail ssh <server> -- <command>`. Design and
risks: [`docs/specs/2026-11-26-ssh-access-design.md`](docs/specs/2026-11-26-ssh-access-design.md).

## The VS Code extension

`vscode/` is an extension around the same client. It installs and updates the plugin, ponytail and restic. It
brings a workspace folder to its latest version as soon as the folder opens (before Claude starts), shows the
version and the lock in the status bar, and offers the commands in the palette ("Tail:"). Claude's turns are still
handled by the plugin's hooks.

Install it from the Extensions tab (search **0effort Tail**, publisher `sgorbietto`), or run
`code --install-extension sgorbietto.0effort-tail`.

## Security

- **Encryption on the PC.** Each user has a workspace key: 32 random bytes made in the browser, used as the password
  of that user's restic repository. The server keeps the key only wrapped (AES-256-GCM) under your passphrase
  (PBKDF2-SHA256, 600,000 iterations), plus a second copy under a recovery code shown once. Without both, the data
  cannot be recovered, by you or by anyone else.
- **Linking a PC.** The key reaches a new PC sealed for that PC's own X25519 key, after you approve it in the browser
  with your passphrase.
- **Append-only storage.** PCs can add versions but not delete them. Pruning needs a short-lived grant from the
  dashboard.
- **Sign-in.** scrypt password hashes, lockout after repeated failures, rate limits, TOTP two-factor with backup
  codes, passkeys (WebAuthn), CSRF protection on every browser call, and a strict Content-Security-Policy.
- **Known limit.** As with any web vault, the page that unlocks your key is served by the server. A compromised
  server could serve a malicious page.

## Updating

New versions are published under [Releases](https://github.com/sgorbietto/0effort_tail/releases).

- **A PC:** run `npx -y --allow-git=all github:sgorbietto/0effort_tail update`, then open a new Claude session (or reload the editor
  window). The dashboard's PC list shows each PC's plugin version and whether it is behind, with this command to
  copy. Running the command again also repairs an install whose plugin folder went missing.
- **The server (Docker):** run `git pull && docker compose up -d --build`.
- **The server (systemd):** run `sudo sh deploy/update.sh`.

## Troubleshooting

| Symptom | Fix |
|---|---|
| `/tail` says the plugin is missing or broken | Run `npx -y --allow-git=all github:sgorbietto/0effort_tail update`, then open a new Claude session |
| `node: command not found` from `/tail` or the hooks (macOS, Linux) | Claude Code was started before Node was installed: restart it. On Windows, running the installer again fixes it without a restart |
| The PC does not appear updated in the dashboard | A PC updates the dashboard each time it talks to the server: run `/tail status` there. If that fails too, see the first two rows |
| `in use on <PC>` | Another PC holds the lock: `/tail take` continues here |
| Git cannot reach `origin` on this PC | Set up git's credentials on this PC (for GitHub: `gh auth login`) |

## Uninstall

Run `claude plugin uninstall 0effort-tail@0effort-tail`, then delete `~/.claude/commands/tail.md` and
`~/.config/0effort-tail/`.

## Development

You need Node 22.13 or newer, git, and on Linux or macOS `bunzip2`. The device side has no npm dependencies. The
server has two: `@simplewebauthn/server` for passkeys and `openid-client` for OpenID Connect.

```sh
npm ci --prefix server
node scripts/fetch-binaries.js   # pinned restic and rest-server into .bin/, checksums verified
npm test                         # unit, server, client and the two-device end-to-end test
```

To run the server from the repo: `TAIL_DATA=./data TAIL_BIN_DIR=./.bin node server/src/main.js`.

To build the VS Code extension: `cd vscode && npm run package` makes `0effort-tail-<version>.vsix`, and
`node --test --import ./test/helpers/isolate.js vscode/e2e/run.mjs` runs its end-to-end test in the VS Code
installed on the PC.

Layout:
- `shared/`: protocol constants and WebCrypto key handling, for the browser and the PC.
- `server/`: the Tail Server (API, sign-in, restic proxy) and the browser app in `server/public/`.
- `client/`: the PC side that the plugin wraps (hooks, the `tail` CLI, the sync engine).
- `runner/`: remote sessions.
- `vscode/`: the extension.

Design notes are in [`docs/specs/`](docs/specs/).

Fonts: Inter, Space Grotesk and JetBrains Mono, under the SIL Open Font License (`server/public/fonts/OFL.txt`).
QR codes: [qrcode-generator](https://github.com/kazuhikoarase/qrcode-generator) by Kazuhiko Arase, MIT.

License: [MIT](LICENSE).
