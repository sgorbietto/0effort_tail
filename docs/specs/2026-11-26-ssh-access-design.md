# SSH access for Claude — design (2026-11-26)

Claude (on a PC or in a remote session) reaches a server over SSH **without any lasting key on the PC**: the Tail
Server signs short-lived SSH certificates for keys made on the spot. Decisions taken with the owner of the project;
what is not here is not done.

## Why certificates, not a stored key

A stored key, however well encrypted on the way, must be opened on the PC to be used: whoever owns the PC copies it,
and it works forever. A certificate signed for a throwaway key lasts one hour, works only from the IP that asked for
it and only as the unix user it names, is logged, and stops being issued the moment the admin says so.

## Guided, for anyone who installs Tail

This ships in the public release: whoever runs a Tail Server, on any host, must get from nothing to a working access
without reading this file. Every step that happens outside Tail (on the host, as root) is shown in the dashboard as
a guide in the style of the runner guide: numbered steps, the exact command with *Copy*, what you should see, and a
*Check* button that tells whether the step worked and, if not, what to look at (sshd refused the config, the CA is
not trusted, the principal is missing, the port is closed, the host key changed). The admin's SSH page starts from
an empty state that explains the feature, its risk and the first step; it shows where each server and each access
stands (installed, tested, last certificate). Copy follows the dashboard's tone, in every dashboard language.

## Pieces

| Piece | Where | Does |
|---|---|---|
| Certificate authority | `server/src/ssh.js` | one Ed25519 CA per Tail Server, private half sealed with `server.key`; signs OpenSSH user certificates in Node (no `ssh-keygen` at run time) |
| Servers | `ssh_servers` table, `/admin/ssh` page | name, host, port, optional gate, the install command for the host |
| Access | `ssh_grants` table, user page | user × server → unix user, approval (`auto` or `2fa`) |
| Workspaces | `ssh_workspace_grants`, workspace settings | which of the owner's accesses a workspace's Claude may use |
| Requests | `ssh_requests` table, `/ssh/approve/:id` page | one row per certificate asked: who, from where, state, when signed |
| Client | `client/ssh.js`, `/tail ssh` | throwaway key, asks for the certificate, waits for approval, opens the gate, runs `ssh` |

## Roles and visibility

- New permission `ssh.access` ("Reach servers over SSH"), **off for every role but Global admin**. Turning it on for
  a role shows a warning: Claude will run commands on the servers you give these users, as the unix user you give
  them; give only users with the least rights you can.
- A user without the permission does not see the section anywhere (workspace settings, profile, API answers 404).
- Only an admin creates servers and accesses. A user never chooses the unix user: they only switch an access the
  admin gave them on or off for each of their workspaces.

## Setting up a server (admin, once)

1. **Settings → SSH servers → Add**: name (`web1`), host, port (22), optional gate.
2. The page shows the **install command** for the host, with *Copy*. It writes, as root:
   - `/etc/ssh/tail_ca.pub` (the CA's public key);
   - `/etc/ssh/sshd_config.d/50-tail.conf`: `TrustedUserCAKeys /etc/ssh/tail_ca.pub` and
     `AuthorizedPrincipalsFile /etc/ssh/tail_principals/%u`;
   - `/etc/ssh/tail_principals/` (root, 755);
   - checks `sshd -t` before `systemctl reload ssh`, and stops if it fails.
   Keys in `authorized_keys` keep working: the CA is only added. A user without a principals file cannot log in with
   a certificate, so nothing opens by itself.
3. **Test**: Tail asks for a certificate for the admin's own access and runs `true` on the server; the page shows the
   result (ok, unreachable, refused, gate closed).

## Giving an access (admin)

On the user's page, **SSH access → Add**: server, unix user, approval (`2fa` is forced when the unix user is `root`
or the admin marks it "can become root"). Each access has its own principal, `tail-<grant id>`.

The unix user must exist on the server with that principal in `/etc/ssh/tail_principals/<user>`. Two ways, chosen by
Tail:

- **Automatic** — only when the admin already has a working access on that server with sudo. The admin clicks
  *Create on the server*, approves with their second factor, and the Tail Server, with a certificate for the admin's
  access, runs one fixed script: create the user (no password, no sudo, home 700, shell `/bin/bash`), write the
  principals file, nothing else. The unix name is checked (`^[a-z_][a-z0-9_-]{0,31}$`, not an existing system
  account unless the admin ticks "use an existing user") before anything runs. The output is shown and kept in the
  access's log.
- **Guided** — when there is no such admin access yet (the first one is always guided). The page shows the exact
  commands for that user and principal, with *Copy*, and a *Check* button that tests the access when done.

Extra restriction (chroot, a forced command) is the admin's to add on the server; the guided view links a short note.
For a public repository the guided path is the one that always works; automatic is a convenience on top.

## A certificate, step by step

1. Claude runs `/tail ssh <server> -- <command>`; at session start, in a workspace with an access switched on,
   Claude is told the command and the servers it may reach.
2. The client makes a throwaway Ed25519 key in `~/.config/0effort-tail/ssh/<server>/` (files 600, deleted at session
   end and when the certificate expires) unless a valid one with a valid certificate is there.
3. It asks `POST /api/ssh/certs {server, workspace_id, pubkey}` with its device token, **over IPv4** (the address the
   SSH connection will come from; the server records `cf-connecting-ip`).
4. The server checks: permission, an access of this user on this server, switched on for this workspace, rate limit
   (10 requests per hour per access). Then:
   - `auto`: signs at once;
   - `2fa`: stores the request as pending (5 minutes) and answers 202 with an approve link. The client prints
     `tail: approve SSH as admin on web1 for 1 hour → <link>` and polls, like pairing.
5. **Approve page**: who asks, the PC (or remote session), its IP, the workspace, the unix user, one hour. *Approve*
   needs a fresh second factor (passkey or TOTP code), never a code typed into the chat.
6. The certificate: principal `tail-<grant id>`, valid from one minute ago to one hour ahead, critical option
   `source-address=<ip>/32`, extensions `permit-pty` only (no agent, port or X11 forwarding), key id
   `tail:<user>:<device>:<request id>`.
7. If the server has a gate, the Tail Server opens it for that IP (see below). The client runs
   `ssh -i <key> -o CertificateFile=<cert> -o IdentitiesOnly=yes -p <port> <unix user>@<host> <command>`; host keys
   are pinned: the admin confirms the host key fingerprint once when adding the server, and the client writes it to
   its own known_hosts file.
8. An SSH refusal with a certificate that should be valid (the IP changed) asks for a new one once, then reports.

**Remote sessions**: the container's device token asks the same way; `2fa` approvals reach the phone the session is
driven from; the container's key dies with it.

## The gate (optional, per server)

Some servers keep port 22 closed and open it per IP through a small web service. A server may have a gate: an HTTPS
URL and a token, sealed with `server.key`. When it signs a certificate, the Tail Server calls
`POST <gate>/open {"ip": "…"}` with that token, so port 22 opens for the requester's IP only, and no gate token sits
on the PCs.

## Revoking and the log

- Switching an access off, removing it, removing the permission from a role, or deleting the server stops new
  certificates at once. A certificate already issued lives at most its hour; *Revoke now* also removes the principal
  from the server (automatic path) so it stops at once.
- Every request is listed on the server's page and the user's page: when, who, PC or session, IP, approved by whom,
  state. Kept 90 days.
- *Rotate CA* (admin, with second factor): a new CA; the install command must be run again on each server.

## Risks, said plainly

- **The CA lives on the Tail Server.** Whoever takes over the Tail Server can sign certificates for every principal
  the hosts accept. Mitigations: `2fa` approval for any unix user that can become root (the server refuses to sign
  those without a fresh approval, whatever its database says, because the approval needs the admin's passkey or TOTP
  secret which the attacker would also need), CA private key sealed with `server.key`, short validity, IP binding,
  rate limits, the log. On a Tail Server that runs on the same host it opens, give root-capable access only to the
  admin.
- **A PC that is taken over** can use a certificate it already has, from its own IP, until the hour ends. No key to
  carry elsewhere.
- **A unix user's rights are the limit**: Tail cannot make an access safer than the unix user behind it.

## Rollout

1. Build and test locally: certificate encoding checked with `ssh-keygen -L`, server routes, the client flow against
   an `sshd` in a test container.
2. On a real server, keep the key you use today until certificates have worked for a while; run the install command
   with a way back ready (a second open SSH session, a console), and test from a new session before closing it.
3. Then remove the old key from the PCs and its line from `authorized_keys`, last.

## Later (not in this design)

- Site preview from a remote session: a temporary Cloudflare quick tunnel from the container (random address, no
  DNS record, closed with the session).
- Other secrets (Cloudflare API tokens): used by the server on the user's behalf, not copied to PCs.
