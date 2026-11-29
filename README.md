# 0effort_tail

*craft with 0effort*

Work continuity for Claude Code across devices: your workspace, Claude's memory and your sessions, always in
sync on every PC you use, encrypted on the device, with the full history kept on **your own** Tail Server.

Companion to [ponytail](https://github.com/DietrichGebert/ponytail), which keeps token use low.

> **Status: in development.** The Tail Server and the Claude plugin run; the full dashboard is next. Designs in
> [`docs/specs/`](docs/specs/).

## Run your Tail Server

You need Docker. On a VPS or at home:

```sh
git clone https://github.com/sgorbietto/0effort_tail.git
cd 0effort_tail
docker compose up -d
docker compose logs tail      # shows the first-run code
```

Open `http://localhost:8080`, enter the first-run code and follow the setup: administrator, branding, who can
join, sign-in methods, sync defaults, public address. Everything can be changed later in **Settings**.

- The container listens on `127.0.0.1:8080` only. Put it behind a reverse proxy or a tunnel that serves
  **https**: PCs refuse to link to a server over plain http unless it is on the same machine.
- Behind Cloudflare, set `TAIL_CLIENT_IP_HEADER: cf-connecting-ip` in `docker-compose.yml`, so rate limits see
  each visitor's own address.
- All data (database, encrypted archives, uploaded logos) lives in the `tail-data` volume. Back it up.
- Locked out (lost password, lost phone, or the only admin locked)? On the server:
  `docker compose exec tail node server/src/cli.js reset-link <username> --clear-2fa` prints a one-time reset link.
- The server never sees your workspaces in clear: they are encrypted on your PCs with a key only your
  encryption passphrase (or your recovery code) can open.

## Link a PC

You need [Claude Code](https://code.claude.com) and Node 22.13 or newer (the plugin's hooks run on Node).

In the Tail Server, **Link a PC** shows one command with the server address and a one-time code. On the PC:

```sh
npx github:sgorbietto/0effort_tail pair https://tail.example.com AB12CD
```

It installs what is missing (the `0effort-tail` plugin, [ponytail](https://github.com/DietrichGebert/ponytail),
restic) and updates what is there, then waits for you to approve the PC in the browser with your encryption
passphrase. If the user is already linked it asks before linking again.

**One install per PC user.** Everything Tail installs lives in the OS user's home (`~/.claude`,
`~/.config/0effort-tail`): another user of the same PC installs and links their own, and the dashboard shows each
as `PC-NAME · user`. The installer says which user it installs for.

**Updating a PC.** In a terminal, then close and reopen Claude (or reload the editor window):

```sh
npx -y github:sgorbietto/0effort_tail update
```

It updates the marketplace and the plugins, and reinstalls the plugin when Claude Code lists it but its folder is
gone (none of its hooks would run). The dashboard's PC list shows each PC's plugin version and whether it is
behind, with this command to copy. Or by hand:

```sh
claude plugin marketplace add sgorbietto/0effort_tail
claude plugin install 0effort-tail@0effort-tail
```

then `/0effort-tail:tail pair https://tail.example.com AB12CD` in Claude.

From then on every session starts from the latest version and every turn is saved. In a folder, `/tail add` makes
it a workspace.

Every workspace has an ID of 8 capital letters and digits (shown by `/tail list` and in the dashboard).

| Command | What it does |
|---|---|
| `/tail list` | Your workspaces: ID, name, latest version, which PC is using it |
| `/tail status` | This workspace: latest version, lock, queue |
| `/tail add` | Makes this folder a workspace and uploads its first version in the background |
| `/tail take [--id ID]` | Takes the lock and brings in the latest version; in a folder that is no workspace, `--id` makes it that workspace on this PC: into this folder when it is empty, else into a subfolder named after it; a workspace folder moved on this PC is followed, with its chats |
| `/tail release` | Gives the lock back |
| `/tail restore [--id ID] [version] [folder]` | A version (default: the latest) into a folder (default: this one) |
| `/tail point "why"` | A restore point: a named version, now |
| `/tail pair <server> [code]` | Links this PC; the approval is awaited in the background |

Claude Code names plugin commands `/0effort-tail:tail`; the short `/tail` is a user command the plugin keeps in
`~/.claude/commands/tail.md`. It runs `~/.config/0effort-tail/tail.mjs`, which finds the installed plugin each
time, so an update never leaves it pointing at a version that is gone; with no plugin on disk it says how to
repair it (a `/tail` of your own is left alone). The quick
ones (`list`, `status`, `add`, `release`, `point`, `pair`) are answered at once by a hook, without a turn of Claude.
A `take` or `restore` that runs longer than two minutes carries on in the background and Claude tells you when it
is done: wait for it before working.

**Restore points.** Claude is told to make one by itself before a risky change (migrations, wide refactors, mass
deletions, rewriting git history, major upgrades); the plugin allows exactly that command in
`~/.claude/settings.json`, nothing more.

**Folders.** A workspace may be in a differently named folder on each PC: versions are restored into this PC's
folder, and Claude is told at every start where the workspace is here, so notes use paths relative to it. What the
OS keeps about a folder (`desktop.ini` with its icon, `Thumbs.db`, `.DS_Store`) is never synced.

**Ponytail.** Ponytail's board keeps a ledger per folder; Tail carries the workspace's rows with each version and
merges them into each PC's ledger under that PC's folder, so every PC's board shows the sessions of all of them.
The same rows go to the Tail Server at each push (in plaintext, like the usage figures): the dashboard's
**Statistics** page and each workspace's *Statistics* tab show ponytail's board for every PC, with the PC each
session started on.

**Git workspaces.** In "Claude + outside git" mode a version holds the files git does not track and Claude's state,
plus where the code comes from. Restored into an empty folder, the repository is cloned first at that version's
commit, with this PC's own git credentials.

**Plugins and MCP.** Each version records the plugins in use and the names of the MCP servers. A restore on
another PC proposes the missing plugins (Claude Code asks when the folder opens) and names the missing MCP servers;
their commands and tokens are never copied.

## The VS Code extension

`vscode/` is an extension around the same client: it installs and updates the plugin, ponytail and restic, brings a
workspace folder to its latest version as soon as it opens (before Claude), shows version and lock in the status bar
and offers the commands in the palette ("Tail:"). Claude's turns stay with the plugin's hooks.

**Install:** in VS Code, Extensions tab → search **0effort Tail** (publisher `sgorbietto`), or
`code --install-extension sgorbietto.0effort-tail`.

```sh
cd vscode && npm run package                                  # → 0effort-tail-<version>.vsix
node --test --import ./test/helpers/isolate.js vscode/e2e/run.mjs   # end to end, in the VS Code installed here
```

## Remote sessions

Claude Code on a workspace from the dashboard, with no PC: Claude works in a container on a **runner** (a machine
with Docker) and you write to it from a chat in the browser, phone included. Off until the admin turns it on in
**Settings → Remote sessions**; a role needs *Start remote Claude sessions* and sets its limits (sessions at once,
vCPU, RAM, idle minutes). Design: [`docs/specs/2026-11-14-remote-sessions-design.md`](docs/specs/2026-11-14-remote-sessions-design.md).

- **Runners connect out** to the Tail Server (no open port, works behind NAT). The admin adds one with a one-time
  code, on this machine or another, and approves it when the fingerprint of its key matches what it printed. Each
  runner gives at most the vCPU, RAM and sessions the admin set; beyond that no session starts.
- **Starting** (workspace → *Remote session*): runner, vCPU and RAM within the role's limits and the runner's free
  room (an admin has no limits but still chooses). The browser seals the workspace key and your Claude token (saved in
  Profile, sealed with your passphrase) for that runner's key: the server relays them and cannot open them. The
  runner does see the workspace in clear while the session runs.
- **The container** is a device of yours for that workspace only, with a token that dies with the session. It takes the
  workspace (and the lock) and runs one Claude Code session through the Agent SDK, set up as on your PC: the plugins,
  MCP servers and preferences each version carries (in `tail-session.json`, inside the encrypted version), the
  workspace's own settings and permissions. It forks the latest chat (a PC may still have it open) and reaches the PCs
  as a chat to `/resume`. Claude's questions and permission requests wait for your answer in the dashboard. It saves
  a version after every turn, and at the end (you stop it, or nobody writes for the idle minutes) saves a last one,
  gives the lock back and is destroyed. Chat messages are sealed with the workspace key both ways.
- **Permissions follow the workspace's settings**, as on a PC; the boundary is still the container (unprivileged user, no
  capabilities, CPU/RAM/PID limits, its own network `tailrun` that must only reach the Internet: see the nftables rule
  in the settings page). Private git repositories need a GitHub token in Profile.

The settings page shows these steps with your code and server address (and, on the Tail Server's own machine, copies
the program from the server's checkout instead of GitHub). On the runner's machine, a Linux one with systemd, one
command at a time, as a user with sudo:

```sh
# 0. Requirements: systemd, Docker (docs.docker.com/engine/install), Node 22.13+ installed system-wide (not nvm), git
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

Steps 1 and 2 skip themselves when already done. The image (`runner/Dockerfile`) holds Node, Claude Code, git, restic
and the Tail client.

## SSH access for Claude

Claude can reach your servers over SSH with **no lasting key on any PC**: the Tail Server has its own certificate
authority and signs a one-hour certificate for a key the PC makes on the spot. A certificate works only from the IP
that asked for it and only as the unix user the admin chose; for root, or a user that can become root, each one waits
for the person to approve it with a passkey or the authenticator app. Every certificate is logged.

The admin follows the guide in **Administration → SSH access**: add the server, run the command it shows on the host
(it trusts the CA, keeps `authorized_keys` working, and checks `sshd` before reloading it), paste the host key it
prints, give an access (user, unix user, approval) and run the commands shown for it. Roles need the permission
"Reach servers over SSH" (off for everyone but the Global admin). Each person then switches an access on in the
workspaces that need it (workspace page, Manage); Claude is told at session start and runs
`/tail ssh <server> -- <command>`. Design and risks: `docs/specs/2026-11-26-ssh-access-design.md`.

## The dashboard

Every workspace has its page: who is working on it, its history with the restore points, the PCs that used it,
and the actions. How actions reach a PC is chosen at setup (and in Settings → Sync):

- **Copy** (default): each action shows the `/tail …` command, with the ID and version, to paste in Claude.
- **Remote**: the action is sent to a PC where Claude is open on that workspace. The command is sealed in the
  browser with a key derived from your workspace key (your encryption passphrase is asked once per tab), so the
  Tail Server relays it but can neither read nor forge it; the PC accepts it only for itself, within 2 minutes,
  once. Commands that change files wait for Claude's current turn to end. The listener lives as long as the
  Claude session; a folder that becomes a workspace mid-session starts it at the next prompt.

A version is saved at every turn; the history groups the turns of one work session (same PC, less than 30 minutes
apart) in one row that opens to show them. Restore points and safety copies always stand alone.

**Progress.** While a PC uploads a version or restores one (at the end of a turn, from `/tail`, or from the
dashboard), the workspace shows a progress bar on the dashboard; a PC that stops reporting for a minute shows as
interrupted.

**Help.** `/tail help` (or `/tail` alone) lists the commands, answered by the hook with no turn of Claude.

**Deleting now.** From the trash, *Delete now* removes a workspace for good without waiting 7 days: admins, and
roles with *Delete a workspace in the trash for good*.

**Pairing.** The PC and the approve page show the same short fingerprint of the PC's key (ABCD-EFGH): approve only
when both match. Opening a pairing link binds nothing; only the approval (with your passphrase) does, and the PC then
says which account it joined.

**Encryption passphrase.** Changing it asks for the account password too, and never touches the recovery wrap: the
recovery code always opens the key. A PC removed from the dashboard forgets its token but keeps the key.

**Safety copies.** Before a restore overwrites a folder, its local work is saved as a safety copy (this happens by
itself when Claude opens on a PC behind the latest version: work always goes on from there); a turn made
while another PC had the workspace is one too (it never covers the newer work). Each stays 24 hours, then leaves the
history, and the owner's next PC removes its encrypted snapshot.
Claude, the editor and `/tail take` opening at once on one PC save that work once: the others wait and find the
folder up to date.

**A chat open in an old window.** A chat that went on on another PC comes here with the next restore, but a window
that had it open still shows what it had: a message written there would split the chat in two. Its messages are
stopped, with the way out, until the chat is opened again for real (in VS Code: Reload Window, then pick it; clicking
it in the history while it is open does not reload it); after three, one goes through, so a window is never stuck.
Opening a chat ends the session that was open in that panel: its end gives the lock back only if no newer session on
this PC took it meanwhile.

**A long chat.** Every message sends the whole chat again. At the end of a turn the plugin reads the context the
last answer used from the chat's own file (no Claude call, no tokens) and, past each 100k tokens, tells you once that
a new chat (`/clear`) would save tokens.

**Deleting an account** (by its owner in Profile, with the password, or by an admin) puts it in the trash with all
its data for 7 days: an admin restores it from the Trash, its PCs paired as before (they are refused meanwhile, not
unpaired); then it goes for good with its encrypted archive. The last active admin cannot be deleted.

**Deleting a workspace** puts it in the trash for 7 days, then it goes for good (its encrypted snapshots are
removed by the owner's next PC: the server never has the key). Nothing on any PC is deleted: the folder stays and
`/tail add` makes it a workspace again. Admins see and restore everyone's trash; a person sees their own only if
their role has *See and restore their own deleted workspaces*.

**Usage.** With each version the plugin sends what the turn used, read from Claude's own transcripts on the PC:
tokens per model (input, output, cache write, cache read), turns and active time. The Tail Server prices it
with Anthropic's list prices, refreshed by itself every day from LiteLLM's public price list (saved in the data
folder; the table in `server/src/prices.js` is only the fallback; `TAIL_PRICES_URL=` empty turns the refresh off),
so a price change never needs anyone to touch it. A resumed session repeats the whole chat in a new transcript:
only the lines after the last read count. The Statistics pages
chart time, cost and tokens per day from these turns, while the list of sessions comes from ponytail.

**Git.** Tail never moves credentials. If a workspace's `origin` cannot be reached from a PC, Claude says once
to set up git's credentials there (for GitHub: `gh auth login`).

**Uninstall:** `claude plugin uninstall 0effort-tail@0effort-tail`, then delete `~/.claude/commands/tail.md` and
`~/.config/0effort-tail/` (with the launcher `tail.mjs`).

## Development

Node 22.13 or newer, git, and on Linux/macOS `bunzip2`. The device side has no npm dependencies; the server has
two (`@simplewebauthn/server` for passkeys, `openid-client` for OpenID Connect).

```sh
npm ci --prefix server
node scripts/fetch-binaries.js   # pinned restic and rest-server into .bin/, checksums verified
npm test                         # unit, server, client and the two-device end-to-end test
```

Run the server from the repo: `TAIL_DATA=./data TAIL_BIN_DIR=./.bin node server/src/main.js`.

Layout: `shared/` (protocol constants, WebCrypto key handling for browser and device), `server/` (Tail Server:
API, sign-in, restic proxy, and the browser app in `server/public/`), `client/` (the device side the plugin
wraps: hooks, `tail` CLI, sync engine).

Fonts: Inter, Space Grotesk and JetBrains Mono under the SIL Open Font License (`server/public/fonts/OFL.txt`).
QR codes: [qrcode-generator](https://github.com/kazuhikoarase/qrcode-generator) by Kazuhiko Arase, MIT.

License: [MIT](LICENSE).
