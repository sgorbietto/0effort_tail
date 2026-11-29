# 0effort_tail — Parte 1: protocollo e sincronizzazione

Stato: bozza da approvare · 2026-11-07

## Obiettivo

Continuità di lavoro con Claude tra dispositivi: un workspace (cartella + memoria di Claude + sessioni) è sempre
disponibile e aggiornato su ogni PC collegato, senza passare da git, con tutta la cronologia conservata e
cifrata sul dispositivo. Installazione e uso devono essere semplici per chiunque: dopo l'installazione tutto
avviene da solo.

## Il sistema intero (contesto)

0effort_tail è un prodotto self-hosted e pubblico (quando sarà stabile). Quattro parti, ognuna con specifica,
piano e realizzazione propri:

1. **Protocollo e sincronizzazione** — questo documento.
2. **Tail Server (Docker)** — archivio, utenti su invito, procedura guidata al primo avvio, accessi
   configurabili (utente/password + 2FA facoltativo, passkey, OIDC generico), dashboard Neumorphism
   "craft with 0effort" con workspace, dispositivi, versioni e utilizzo.
3. **Plugin `0effort-tail`** — hook, comando `/tail`, installatore.
4. **Installazione sulla VPS** — `tail.example.com` dietro il tunnel Cloudflare (gestita nel workspace della VPS).

Una sola repository, `sgorbietto/0effort_tail`: `plugin/`, `server/`, `docker-compose.yml`, `docs/`.

### Ponytail

0effort_tail è un **compagno** di ponytail, non un fork: l'installatore installa anche ponytail
(`dietrichgebert/ponytail`), che fa il suo lavoro (meno token, codice minimo). Tail **non legge e non dipende**
da nessun file, formato o API interna di ponytail (CSV della band, board, hook): un aggiornamento di ponytail non
può rompere tail. L'utilizzo (token, costo, tempo) tail lo calcola da sé dalle trascrizioni di Claude.

### Login "con Claude"

Anthropic oggi non offre un login OAuth/OIDC per app di terzi. L'integrazione con Claude è il plugin stesso:
il dispositivo si collega al Tail Server una volta dal browser. Il Tail Server (parte 2) avrà un OIDC generico configurabile
(Google, Microsoft, GitHub, Authentik/Keycloak) a cui aggiungere un preset Claude se Anthropic lo aprirà.

## Componenti

### Sul dispositivo

- **Plugin `0effort-tail`** (Node, nessuna dipendenza npm: crittografia nativa `node:crypto`):
  hook `SessionStart` e `Stop`, comando `/tail`.
- **restic**: scaricato dal plugin dalle release ufficiali GitHub al primo avvio, SHA-256 verificato con i
  checksum firmati della release; versione fissata nel plugin.
- **Stato locale** in `~/.config/0effort-tail/` (permessi solo utente; su Windows ACL del solo utente):
  `device.json` (indirizzo del Tail Server, id, nome, token), `key` (chiave del repository restic), `workspaces.json` (cartella locale →
  id workspace, ultima versione sincronizzata), `queue/` (caricamenti in attesa), `log/`.
  Niente viene scritto nella cartella del workspace (niente file finiti per errore nei commit).

### Sul server (docker compose)

- **Tail Server**: API (questo protocollo), dashboard e accessi (parte 2). Unico servizio esposto, solo verso il
  reverse proxy o `127.0.0.1`.
- **rest-server** (restic) in modalità `--append-only`, raggiungibile solo attraverso il Tail Server, che verifica il
  token del dispositivo e inoltra a `/restic/<utente>/`.
- Un repository restic **per utente** (deduplica anche tra workspace). Ogni versione (snapshot) porta i tag
  `ws:<id>`, `dev:<id>`, `mode:<modalità>` ed eventualmente `conflict`.

## Account, dispositivi e indirizzo del server

Tre cose distinte:

1. **Account sul Tail Server** — li crea o li invita solo l'amministratore; chi non ha un account non entra.
   I metodi di login (password + 2FA, passkey, OIDC come GitHub o Google) li abilita l'amministratore dal pannello.
   Un login esterno è solo un modo di entrare in un account esistente: dal profilo «Collega GitHub» associa
   l'identità GitHub all'account; un'identità non associata (o senza invito) viene rifiutata.
2. **Dispositivo** — appartiene a un account e a un Tail Server; si collega con un abbinamento approvato da
   quell'account nel browser. L'indirizzo del Tail Server (remoto o locale, è solo un URL) arriva con il comando
   di collegamento e resta in `device.json`.
3. **Credenziali git** — non sono compito di tail, che non sposta mai segreti: restano su ogni PC
   (`gh auth login` una volta). Se mancano e il workspace ha un remote, il plugin lo segnala con una riga.

Un dispositivo è collegato a un solo Tail Server (più server: possibile in futuro, `device.json` diventerebbe un
elenco).

## Chiavi e cifratura

- **Chiave dei workspace** (K): 32 byte casuali generati nel browser al collegamento del primo dispositivo; è la
  password del repository restic dell'utente. Il server non la vede mai in chiaro.
- **Frase di cifratura**: scelta dall'utente al primo avvio. Il browser ne ricava KEK = PBKDF2-SHA256
  (600.000 iterazioni, sale casuale) e conserva sul server solo K cifrata con AES-256-GCM sotto KEK.
- **Codice di recupero**: generato al primo avvio, mostrato una volta; cifra una seconda copia di K. Senza frase
  e senza codice i dati sono irrecuperabili (detto chiaramente all'utente).
- **Chiave del dispositivo**: coppia X25519 creata dal plugin; K arriva al dispositivo sigillata per la sua
  chiave pubblica (ECDH X25519 → HKDF-SHA256 → AES-256-GCM).
- Limite noto: la pagina di sblocco è JavaScript servito dal server; un server compromesso potrebbe servire una
  pagina malevola (stesso limite delle web vault tipo Bitwarden). Da documentare.

## Flussi

### Collegare un dispositivo

Si parte dal browser (consigliato, l'indirizzo arriva da solo):

1. Sul PC nuovo l'utente apre il Tail Server, accede e preme «Collega questo PC» (`POST /api/pairings`, sessione
   del browser). La pagina mostra un solo comando con indirizzo e codice monouso (6 caratteri, 10 minuti):
   `npx github:sgorbietto/0effort_tail pair https://tail.example.com AB12CD` — oppure, con il plugin già
   installato, `/tail pair https://tail.example.com AB12CD`.
2. Il comando installa ciò che manca (plugin, ponytail, restic), crea la coppia X25519 e chiama `POST /api/pair`
   con codice, nome del PC e chiave pubblica → riceve `pair_id`.
3. La pagina, ancora aperta, mostra «PC-UFFICIO collegato» e chiede la frase di cifratura. Il browser ricava
   KEK, apre K, la sigilla per la chiave pubblica del dispositivo e la invia (`POST /api/pair/{id}/approve`).
4. Il plugin interroga `GET /api/pair/{id}` (ogni 2 s, massimo 10 minuti) → riceve token del dispositivo e K
   sigillata, la apre e la salva insieme all'indirizzo del Tail Server.

In alternativa si parte dal PC: `/tail pair https://tail.example.com` (senza codice; senza indirizzo lo chiede in
una riga) chiama `POST /api/pair` senza codice, riceve un codice e apre il browser su `…/pair?code=…`; l'utente
accede, confronta nome del PC e codice, e si prosegue dal punto 3. Ogni codice vale una volta.

Il **primo dispositivo** di un utente fa lo stesso, ma nel browser sceglie la frase (e riceve il codice di
recupero) invece di scriverla: K nasce lì e il repository restic viene inizializzato dal plugin.

### Inizio sessione (`SessionStart`)

1. Trova il workspace della cartella corrente in `workspaces.json`; se non c'è, non fa nulla (il workspace si
   aggiunge con `/tail add` o dalla dashboard).
2. `GET /api/workspaces/{id}` → ultima versione, lucchetto.
3. Se il lucchetto è di un altro dispositivo ed è valido: una riga a Claude («in uso su PC-A, ultimo turno
   14:02 — `/tail take` per continuare qui») e nessun ripristino.
4. Se la versione sul Tail Server è più nuova di quella sincronizzata qui:
   - nessuna modifica locale dall'ultima sincronizzazione → ripristina;
   - modifiche locali → non tocca nulla e chiede all'utente (tieni la tua / prendi quella del Tail Server / confronta).
5. Prende il lucchetto (`POST /api/workspaces/{id}/lock`, durata 15 minuti).

**Ripristino**: `restic restore` in una cartella temporanea accanto alla destinazione, poi scambio; mai un
workspace a metà. Ripristina due radici: la cartella del workspace e `~/.claude/projects/<slug>/` (memoria e
sessioni), con `<slug>` ricalcolato dal percorso locale (rimappatura se diverso dall'originale).

### Fine turno (`Stop`)

1. Processo staccato (l'utente non aspetta): `restic backup` delle radici secondo modalità ed esclusioni.
2. `POST /api/workspaces/{id}/versions` con id della versione, dispositivo, dimensione, file cambiati e
   l'utilizzo del turno (token, costo, tempo) calcolato dalla trascrizione. Rinnova il lucchetto.
3. Se il lucchetto è passato a un altro dispositivo: la versione viene salvata con tag `conflict`
   («copia in conflitto da PC-A»), nulla viene sovrascritto, una riga a Claude al turno successivo.
4. Server irraggiungibile: il caricamento resta in `queue/` e riparte al turno successivo; Claude avvisa una
   sola volta.

### Comando `/tail`

Risposte di una riga, nessun elenco nel contesto di Claude.

| Comando | Cosa fa |
|---|---|
| `/tail status` | Workspace, ultima versione, lucchetto, coda |
| `/tail add` | Aggiunge la cartella corrente come workspace (sceglie la modalità predefinita) |
| `/tail take` | Prende il lucchetto e scarica l'ultima versione |
| `/tail release` | Rilascia il lucchetto |
| `/tail restore [versione] [cartella]` | Ripristina una versione, qui o in una nuova cartella |
| `/tail pair [indirizzo] [codice]` | Collega questo PC a un Tail Server |

Dalla dashboard (parte 2): «scarica su questo PC» genera un comando `/tail restore …` da incollare.

## Modalità ed esclusioni

Per workspace, scelte dalla dashboard; il predefinito si imposta al primo avvio.

| Modalità | Cosa sincronizza |
|---|---|
| **Completo** | Tutta la cartella, `.git` compreso, più lo stato di Claude |
| **Claude + fuori git** | Stato di Claude e i file non tracciati e non ignorati da git |
| **Solo Claude** | Memoria, sessioni, `CLAUDE.md`, `.claude/` |

Una cartella senza git in modalità «Claude + fuori git» si comporta come «Completo».

- **Sempre escluse** (non disattivabili): `.env*`, `*.pem`, `*.key`, `id_*`, `*.p12`, `*.pfx`,
  `credentials*`, `.ssh/`, `*.kdbx`.
- **Escluse di default** (modificabili): `node_modules/`, `.venv/`, `dist/`, `build/`, `__pycache__/`,
  `.cache/`.

## Cronologia e conservazione

- Ogni fine turno è una versione; nessuna sovrascrittura, append-only lato server.
- Regola di conservazione per workspace: «tieni tutto» (predefinito), «ultime N», «ultimi X giorni».
- Il server non ha la chiave, quindi non può potare. Su richiesta dalla dashboard il primo dispositivo collegato
  esegue `restic forget --prune` con un permesso temporaneo (non append-only) confermato dall'utente.

## Dispositivi

- La dashboard mostra per ogni workspace i dispositivi che lo hanno usato, ultima attività, versione.
- **Rimuovi dispositivo**: token invalidato; il plugin al primo errore 401 cancella K locale e chiede di
  ricollegare.
- **Ruota chiave** (dal browser, con la frase): nuova K, `restic key add`/`key remove`, risigillata per i
  dispositivi rimasti. Serve per escludere un dispositivo anche dai dati già visti.

## API (bozza)

Tutte JSON su HTTPS; `Authorization: Bearer <token dispositivo>` tranne `POST /api/pair` e `GET /api/pair/{id}`
(autorizzati dal codice monouso) e le chiamate «(browser)», che usano la sessione della dashboard.

| Metodo e percorso | Uso |
|---|---|
| `POST /api/pairings` | (browser) Crea un codice di collegamento |
| `POST /api/pair` | Il plugin si presenta (con o senza codice) |
| `GET /api/pair/{id}` | Il plugin attende l'approvazione |
| `POST /api/pair/{id}/approve` | (browser) Approva e consegna K sigillata |
| `GET /api/workspaces` | Elenco workspace dell'utente |
| `POST /api/workspaces` | Nuovo workspace (nome, modalità) |
| `GET /api/workspaces/{id}` | Ultima versione, lucchetto, impostazioni |
| `POST /api/workspaces/{id}/lock` · `DELETE …/lock` | Prende / rinnova · rilascia |
| `POST /api/workspaces/{id}/versions` | Registra una versione e l'utilizzo |
| `* /restic/…` | Inoltro a rest-server, solo per il repository dell'utente |

## Errori

| Caso | Comportamento |
|---|---|
| Server irraggiungibile | Lavoro normale, coda, un avviso |
| restic fallisce | Log locale, una riga di avviso, la versione resta in coda |
| Ripristino interrotto | Cartella temporanea scartata, workspace intatto |
| Token revocato | K locale cancellata, richiesta di ricollegamento |
| Frase sbagliata | Il browser lo dice; nessun tentativo arriva al server |

## Test

- Unitari: sigilla/apri, frase sbagliata, K sigillata per un altro dispositivo; filtri di modalità ed
  esclusioni; rimappatura dello slug.
- End-to-end: `docker compose up` e due dispositivi finti in cartelle temporanee — abbinamento, carica,
  ripristino in un percorso diverso, conflitto di lucchetto, coda offline, dispositivo revocato.
- CI su Windows e Linux.
- Primo passo del piano: prova reale che `/resume` di Claude Code ritrova le sessioni ripristinate in un percorso
  diverso.

## Fuori da questa parte

- Ricerca di segreti dentro il contenuto dei file (si filtra per nome).
- Sincronizzazione continua mentre Claude lavora (si sincronizza a fine turno).
- Altri agenti oltre a Claude Code.
