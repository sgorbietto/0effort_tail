# 0effort_tail — Workspace con ID, punti di ripristino, ambiente, dashboard live e comandi dalla dashboard

Stato: da approvare · 2026-11-09 · Nasce dal primo uso reale (un secondo PC). Assorbe parte della 2b.
Specifiche madri: `2026-11-07-sync-design.md`, `2026-11-08-tail-server-2a-design.md`, `2026-11-08-plugin-3-design.md`.

## Obiettivo

Lavorare su più workspace e più PC senza ricordare nomi né percorsi; avere punti di ripristino prima delle
modifiche rischiose (anche creati da Claude); ritrovare plugin e MCP quando si ripristina; una dashboard che si
aggiorna da sola e da cui si può fare tutto quello che si fa con `/tail`.

## 1. ID dei workspace

- Ogni workspace ha un **ID di 8 caratteri maiuscoli casuali** (alfabeto `ABCDEFGHJKLMNPQRSTUVWXYZ23456789`: niente
  `0/O/1/I`), unico, mai riusato. I workspace esistenti ricevono il loro alla migrazione.
- L'ID si vede in dashboard (con «copia») e in `/tail list`. Ovunque si accetta l'ID in maiuscolo o minuscolo.

## 2. Comandi `/tail`

| Comando | Cosa fa |
|---|---|
| `/tail list` | Una riga per workspace: ID, nome, ultima versione, su quale PC è in uso |
| `/tail add` | Come oggi |
| `/tail take [--id ID]` | In un workspace collegato: come oggi. In una cartella **non collegata** con `--id`: collega la cartella a quel workspace, ci porta l'ultima versione (con il `git clone` se serve) e prende il lucchetto: «continuo qui quel workspace». Nessuna branch: la cartella diventa quel workspace su questo PC |
| `/tail release` | Come oggi |
| `/tail restore [--id ID] [versione] [cartella]` | Senza versione: l'ultima. Senza cartella: quella in cui sei. In una cartella non collegata serve `--id`; una cartella non vuota non viene svuotata (si aggiunge, non si cancella) |
| `/tail point "motivo"` | Punto di ripristino: una versione subito, con un nome |
| `/tail status`, `/tail pair` | Come oggi |

`--ws <nome>` sparisce (prodotto non ancora pubblico). `list`, `point`, `status`, `add`, `release`, `pair`
rispondono subito (hook, nessun turno di Claude); `take` e `restore` passano dal comando.

## 3. Punti di ripristino

- Una versione può avere un **nome** (fino a 120 caratteri). Il server lo conserva; la dashboard mostra i punti
  in evidenza nella cronologia e li ripristina come qualunque versione.
- **Regola del plugin**: all'inizio di ogni sessione in un workspace collegato, Claude riceve una riga di contesto:
  prima di una modifica rischiosa (migrazioni di database, refactor estesi, cancellazioni di massa, riscritture
  della storia git, aggiornamenti di dipendenze principali) crea un punto con
  `node "<plugin>/client/cli.js" point "<motivo breve>"`.
- **Permesso**: l'installatore e l'hook di inizio sessione mantengono in `~/.claude/settings.json` una sola voce
  `permissions.allow` per esattamente quel comando (`Bash(node "<plugin>/client/cli.js" point:*)`), aggiornata
  quando il plugin cambia cartella; mai un permesso su tutto `node`. Le altre impostazioni non vengono toccate.

## 4. Ambiente: plugin e MCP

- Ogni versione registra l'**ambiente di Claude** usato: plugin attivi (`enabledPlugins` di `~/.claude/settings.json`)
  con la sorgente del loro marketplace, e i **nomi** dei server MCP dell'utente e del progetto (mai comandi,
  variabili, intestazioni o URL: possono contenere token).
- Al ripristino (take, restore, inizio sessione):
  - plugin mancanti → scritti in `.claude/settings.local.json` del workspace (`enabledPlugins` +
    `extraKnownMarketplaces`): è il meccanismo di Claude Code, che all'apertura **propone di installarli**.
    `settings.local.json` perché non finisce nei commit;
  - MCP mancanti → un avviso a Claude, una volta: «MCP che usavi su <PC>: X, Y — aggiungili con `claude mcp add`».
    Quelli del progetto (`.mcp.json`) arrivano già con la cartella.

## 5. Dashboard live

- `GET /api/events` (sessione del browser): Server-Sent Events. Il server avvisa le pagine aperte di ogni
  cambiamento che riguarda l'utente (nuova versione, lucchetto, PC collegato o rimosso, workspace, inviti,
  impostazioni; agli amministratori anche utenti e registrazioni). La pagina ricarica solo il pezzo interessato.
  Battito ogni 25 s (Cloudflare chiude le connessioni ferme dopo 100 s); riconnessione automatica.
- **Tema e lingua** diventano del profilo: cambiandoli, si aggiornano subito in tutte le pagine aperte su ogni
  dispositivo. Senza accesso restano nel browser come oggi.

## 6. Workspace in dashboard (parte della 2b)

- **Home**: elenco dei workspace con ID, nome, modalità, ultima versione, e **su quali PC sono in uso adesso**
  (un PC può avere più workspace aperti; ogni workspace al massimo un PC con il lucchetto).
- **Pagina del workspace**: cronologia delle versioni (PC, ora, file cambiati, utilizzo del turno), punti di
  ripristino in evidenza, PC che l'hanno usato, azioni (§7), elimina.
- **Elimina** → **cestino** per 7 giorni, poi cancellazione definitiva (database e snapshot):
  - l'utente vede il proprio cestino solo con il permesso di ruolo **`workspace.trash`** (nuovo); senza, il
    workspace sparisce per lui e lo può ripristinare solo l'amministratore;
  - l'amministratore vede il cestino di tutti e ripristina per chiunque;
  - **sui PC non si cancella nulla**: al primo contatto il PC riceve «workspace rimosso dal Tail Server»,
    scollega la cartella (che resta com'è) e lo dice a Claude una volta; con `/tail add` si ricollega come nuovo.

## 7. Azioni dalla dashboard

L'amministratore sceglie in configurazione (procedura guidata e Impostazioni) come la dashboard agisce sui PC:

- **Copia** (predefinito): ogni azione (take, release, restore di una versione, punto di ripristino) mostra il
  comando `/tail …` completo di ID e versione, da copiare in Claude.
- **Remoto**: l'azione arriva al PC e si esegue lì. Regole:
  - solo verso un PC **collegato a quel workspace e con una sessione di Claude aperta** in quella cartella; la
    dashboard mostra quali PC sono raggiungibili, gli altri no;
  - all'inizio sessione il plugin avvia un **ascoltatore** legato alla sessione (finisce con la sessione) che
    resta in attesa dei comandi (long polling HTTPS, 50 s, sul canale autenticato del dispositivo);
  - **cifratura e firma end-to-end**: il comando è cifrato e firmato nel browser con una chiave derivata dalla
    chiave dei workspace (HKDF da K, quindi serve la frase di cifratura, chiesta una volta per scheda); il server
    inoltra solo un blob che non può leggere né falsificare; il PC verifica firma, scadenza (2 minuti) e uso unico
    prima di eseguire. Vale anche per i server locali senza https;
  - un comando che tocca i file (take, restore) aspetta che Claude abbia finito il turno in corso; l'esito torna
    alla dashboard (fatto / errore con il motivo).

## Errori

| Caso | Comportamento |
|---|---|
| `--id` sconosciuto | «nessun workspace con ID X — `/tail list`» |
| Ripristino in cartella non collegata senza `--id` | Lo stesso messaggio |
| `git clone` non autorizzato | Lo dice (credenziali), niente ripristinato, si rilancia |
| Comando remoto verso un PC senza sessione | La dashboard non lo permette |
| Comando remoto scaduto o già usato | Il PC lo rifiuta, la dashboard mostra «scaduto» |
| Workspace eliminato mentre un PC ci lavora | Il PC scollega la cartella al primo contatto, nulla cancellato |

## Test

Unitari e di integrazione come per le parti precedenti; in più **test delle pagine nel browser** (Playwright,
già usato a mano): dashboard live, cestino, azioni copia e remoto, conto alla rovescia, messaggi che restano. CI
su Windows e Linux.

## Fuori

Più Tail Server per PC, condivisione di un workspace tra utenti diversi, notifiche fuori dalla dashboard.
