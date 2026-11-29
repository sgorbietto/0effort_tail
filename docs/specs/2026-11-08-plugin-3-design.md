# 0effort_tail — Parte 3: plugin `0effort-tail`

Stato: design approvato in chat · 2026-11-08 · Specifica madre: `2026-11-07-sync-design.md`

## Obiettivo

Rendere il lato dispositivo della parte 1 (`client/`: hook, CLI `tail`, sincronizzazione) un **plugin di Claude
Code** che si installa con un comando, insieme a ponytail e restic, e che con ogni versione invia l'utilizzo del
turno calcolato dalle trascrizioni.

## Plugin

La radice della repository è insieme marketplace e plugin (come ponytail):

- `.claude-plugin/marketplace.json`: marketplace `0effort-tail`, un plugin `0effort-tail` con `source: "./"`.
- `.claude-plugin/plugin.json`: nome `0effort-tail`, versione `0.1.0`, autore `sgorbietto`, descrizione
  "Work continuity for Claude Code across devices, self-hosted and encrypted. craft with 0effort".
- `hooks/hooks.json`: `SessionStart` → `client/hooks/session-start.js`; `UserPromptSubmit` →
  `client/hooks/prompt.js`; `Stop` e `SessionEnd` → `client/hooks/stop.js`. Comando
  `node "${CLAUDE_PLUGIN_ROOT}/client/hooks/<file>"`, timeout 15 s. Gli hook escono sempre con 0.
- `commands/tail.md`: esegue `node "${CLAUDE_PLUGIN_ROOT}/client/cli.js" $ARGUMENTS` prima che Claude legga il
  prompt (`` !`…` ``, `allowed-tools: Bash(node:*)`) e chiede a Claude di ripetere solo quella riga.

Requisito: Node 22.13 o più recente nel `PATH` (detto nel README).

## Comandi senza attese

Un comando lanciato da `/tail` ha un tempo massimo; nessun comando deve restare appeso:

- `tail pair <server> [codice] --detach` (usato da `/tail pair`): si presenta al Tail Server, stampa il link da
  approvare e lascia l'attesa (ogni 2 s, massimo 10 minuti) a un processo staccato; a collegamento avvenuto
  lascia l'avviso «tail: paired with <server> as <nome>», che Claude riceve al prompt successivo. Se scade:
  «tail: pairing expired, run /tail pair again». Senza `--detach` (terminale, installatore) resta in primo piano.
- `tail add`: registra il workspace, mette in coda la prima versione e la carica in un processo staccato;
  risponde subito «tail: added <nome> (<modalità>) · first version uploading».
- `take` e `restore` restano sincroni (si lavora solo dopo). Primo passo del piano: misurare il tempo massimo
  reale di `` !`…` `` in un comando di plugin; se è sotto i 10 minuti, il comando del plugin lo dice nella
  risposta quando un ripristino viene interrotto (il ripristino è già atomico: cartella temporanea poi scambio).
- Gli avvisi indicano i comandi di Claude: `/tail take`, `/tail pair`, `/tail add`.

## Installatore

`npx github:sgorbietto/0effort_tail pair <server> [codice]` (`bin` in `package.json` → `scripts/install.js`):

1. Controlla Node ≥ 22.13 e il comando `claude`; se mancano, una riga dice cosa installare ed esce con 1.
2. Se `0effort-tail` non è installato: `claude plugin marketplace add sgorbietto/0effort_tail` e
   `claude plugin install 0effort-tail@0effort-tail`.
3. Se `ponytail` non è installato: `claude plugin marketplace add dietrichgebert/ponytail` e
   `claude plugin install ponytail@ponytail`. Tail non legge e non dipende da ponytail; si può disinstallare.
4. Scarica restic (`ensureBinary`, checksum verificato).
5. Collega il PC in primo piano (come `tail pair` senza `--detach`).

Ogni passo stampa una riga; un passo fallito ferma l'installatore con il motivo. Rilanciarlo è sicuro: salta ciò
che c'è già. Con la repository privata `npx github:` e il marketplace funzionano solo con l'accesso a GitHub
configurato sul PC.

## Utilizzo dalle trascrizioni

Il processo staccato del push, prima di registrare una versione, legge la trascrizione della sessione
(`transcript_path` dell'hook, salvato nel lavoro in coda) dal punto in cui si era fermato:

- Stato locale `usage.json` in `~/.config/0effort-tail/`: percorso della trascrizione → byte già letti. Si legge
  solo fino all'ultima riga completa; due lavori accodati non contano mai due volte lo stesso turno.
- Conta le righe `type: "assistant"` con `message.usage`, **una volta per `message.id`** (le risposte divise in
  più righe ripetono lo stesso utilizzo). Righe malformate: saltate.
- Invia con la versione `usage`:
  `{ models: { "<modello>": { input, output, cache_write, cache_read } }, turns, active_ms }`
  — `turns`: prompt dell'utente (righe `type: "user"` che non sono risultati di strumenti); `active_ms`: per ogni
  turno, dal prompt all'ultima riga dell'assistente.
- Il **costo non lo calcola il plugin**: lo calcola la dashboard (parte 2b) da un listino sul server modificabile
  dall'amministratore (prezzi che cambiano non richiedono di aggiornare i PC; lo storico resta ricalcolabile).
- Trascrizione assente o illeggibile: versione registrata senza `usage`.

## Credenziali git

Una volta per workspace e per PC, nel processo staccato: se la cartella è un repository git con un remote
`origin`, `git ls-remote --exit-code origin HEAD` con `GIT_TERMINAL_PROMPT=0`, `GCM_INTERACTIVE=never` e 10 s di
tempo massimo. Se fallisce: avviso «tail: git cannot reach origin from this PC — set up its credentials here (for GitHub: gh auth login)» (anche SSH senza domande: `BatchMode=yes`). L'esito
(riuscito o avvisato) si salva in `workspaces.json` e non si riprova. Tail non sposta mai credenziali.

## Errori

| Caso | Comportamento |
|---|---|
| Node assente o vecchio | L'installatore lo dice; gli hook non possono partire (requisito nel README) |
| `claude` assente | L'installatore lo dice ed esce |
| Installazione di un plugin fallita | Riga con il motivo, installatore fermo, rilanciabile |
| Abbinamento staccato scaduto o rifiutato | Avviso al prompt successivo |
| Trascrizione illeggibile | Versione senza utilizzo, riga nel log locale |
| `git ls-remote` fallisce | Un solo avviso per workspace e PC |

## Test

- Unitari: utilizzo (righe divise con lo stesso `message.id`, posizione salvata tra due letture, riga
  incompleta in fondo, righe malformate, risultati di strumenti non contati come turni); installatore con un
  `claude` finto nel `PATH` (salta ciò che c'è, si ferma al primo errore); `pair --detach` (avviso a
  collegamento avvenuto e a scadenza); avviso git una sola volta.
- Il manifesto validato con `claude plugin validate` se presente, altrimenti con un test sui campi.
- Prova reale su questo PC (Windows, Claude Code 2.1.248): plugin installato dalla cartella locale, Tail Server
  locale, cartella di prova collegata: gli hook partono, `/tail status` risponde, una versione arriva con
  l'utilizzo, il processo staccato sopravvive alla chiusura di Claude (`SessionEnd`).
- CI su Windows e Linux, Node 22 e 24.

## Esito delle prove reali (Claude Code 2.1.248, Windows)

- I comandi dei plugin hanno sempre il prefisso: `/0effort-tail:tail`; `/tail` da solo è «Unknown command».
  Il `/tail` corto è un comando utente `~/.claude/commands/tail.md` (con una riga-firma) scritto
  dall'installatore e riscritto a ogni inizio sessione con il percorso del plugin in uso; un `/tail` dell'utente
  (senza firma) non viene mai toccato.
- `` !`…` `` in un comando ha 120 s: oltre, il comando passa in background e Claude riceve l'esito quando finisce.
- `${CLAUDE_PLUGIN_ROOT}` arriva con le barre `/`; gli hook partono anche con spazi nel percorso.
- Il processo staccato avviato da `SessionEnd` sopravvive alla chiusura di Claude.
- Una fine sessione senza nulla di nuovo rilascia solo il lucchetto, senza versione vuota.

## Fuori da questa parte

`/tail unpair`, linea di stato, listino e grafici dell'utilizzo (2b), opzione per non installare ponytail,
collegamento a più Tail Server.
