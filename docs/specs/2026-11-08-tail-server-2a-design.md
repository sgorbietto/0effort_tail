# 0effort_tail — Parte 2a: Tail Server (Docker, accessi, utenti, collegamento dei PC)

Stato: bozza da approvare · 2026-11-08

## Obiettivo

Rendere tail **usabile**: chi installa il Tail Server con Docker lo configura dal browser, invita le persone,
ognuno entra con il metodo scelto, crea la propria frase di cifratura e collega i propri PC. Con la parte 3
(plugin) e la parte 4 (installazione sul server) si sincronizza davvero. La dashboard ricca (utilizzo, cronologia,
impostazioni dei workspace, vista amministratore sui dettagli, cestino dei workspace) è la parte 2b.

Mockup approvato: stile Neumorphism chiaro e scuro, colore
d'accento, tutto responsive (dal telefono al desktop).

## Decisioni prese con l'utente

- Ordine: 2a → plugin (3) → VPS (4) → dashboard (2b).
- Interfaccia **inglese e italiano**, a scelta dell'utente (nessun'altra lingua).
- **Ruoli** con permessi, assegnati dall'amministratore; un ruolo fisso **Global admin** senza limiti.
- Permessi e limiti di un ruolo: spazio massimo, numero massimo di workspace e di dispositivi; gestione della
  cronologia (ripristino di versioni vecchie, richiesta di pulizia, regola di conservazione); metodi di accesso
  consentiti e 2FA obbligatorio.
- Un utente può **sempre** eliminare i propri workspace (cestino nascosto di 7 giorni, ripristinabile
  dall'amministratore: parte 2b). Crea workspace fino al limite del ruolo.
- Ingresso: **solo su invito**, oppure **invito + registrazione da approvare** — scelto nella configurazione
  (per esempio: solo invito).
- Il Global admin vede **tutti i dettagli** degli utenti (mai i contenuti, cifrati) e può gestirli.
- **Marchio configurabile** nella prima installazione e dopo: nome del sito, logo, «crafted with» (testo, nome,
  logo, link). Di base: nome «tail», logo di tail (nuovo, nello stile del mockup), «crafted with 0effort» con la
  ranocchia di 0effort. Chi installa li sostituisce o li toglie.

## Installazione

```sh
docker compose up -d        # poi aprire http://localhost:8080
docker compose logs tail    # il codice del primo avvio
```

- **Un container** (`node:24-alpine`, utente non root): il Tail Server avvia e sorveglia i due rest-server
  (append-only e completo) su porte locali interne al container, e li riavvia se cadono.
- **Un volume** `/data`: database, repository restic, file del marchio caricati.
- `docker-compose.yml` pubblica di default solo `127.0.0.1:8080` (dietro un proxy o un tunnel). Variabili:
  `TAIL_CLIENT_IP_HEADER` (es. `cf-connecting-ip` dietro Cloudflare), `TAIL_PORT`.
- Il binario rest-server è scaricato nell'immagine con lo SHA-256 fissato (stesso elenco di `client/binaries.js`).
- Font (Inter, Space Grotesk, JetBrains Mono, licenza OFL) inclusi nell'immagine: nessuna richiesta a Google.

## Primo avvio (procedura guidata)

Finché non esiste un amministratore, ogni pagina porta alla procedura guidata, che chiede il **codice del primo
avvio** stampato nei log del container (12 caratteri, valido finché la procedura non termina): chi raggiunge
l'indirizzo per primo non può prendersi il server.

Passi (tutti modificabili dopo da Impostazioni):

1. Lingua.
2. Amministratore: nome utente, password (minimo 8 caratteri; scelta dell'utente 2026-11-08, la frase di cifratura resta a 12), 2FA facoltativo (TOTP, con QR).
3. Marchio: nome del sito, logo, «crafted with» — anteprima dal vivo, valori di base già inseriti.
4. Ingresso: solo invito / invito + registrazione da approvare.
5. Metodi di accesso: password (sempre disponibile per il Global admin), passkey, GitHub, Google, OIDC generico
   (issuer, client ID, client secret); per ognuno l'indirizzo di ritorno da copiare nel provider.
6. Sincronizzazione: modalità predefinita dei nuovi workspace, esclusioni predefinite (oltre a quelle fisse).
7. Indirizzo pubblico del server (precompilato da quello in uso): serve per passkey, OIDC e il comando di
   collegamento.

## Accessi

| Metodo | Come |
|---|---|
| Password | scrypt (`node:crypto`), sale per utente; blocco di 15 minuti dopo 5 tentativi falliti per utente; limite per IP |
| 2FA | TOTP RFC 6238 (`node:crypto`), 30 s, 6 cifre, finestra ±1; 10 codici di riserva monouso; obbligatorio se il ruolo lo chiede (configurazione al primo accesso) |
| Passkey | WebAuthn con `@simplewebauthn/server`; più passkey per utente, con nome; `userVerification: required` |
| GitHub | OAuth (GitHub non è OIDC): codice + `state`, identità = id numerico GitHub |
| Google, OIDC generico | `openid-client`: discovery, codice + PKCE + `state` + `nonce`, verifica dell'ID token; identità = `iss` + `sub` |

- Un accesso esterno entra solo in un account **già associato**: dal profilo «Collega GitHub/Google/…». Un'identità
  sconosciuta riceve «account non trovato» (con la registrazione aperta può iniziare una richiesta di registrazione).
- Sessione: cookie `tail_session` HttpOnly, `SameSite=Lax`, `Secure` quando l'indirizzo pubblico è https; 12 ore,
  rinnovata con l'uso. **CSRF**: ogni chiamata del browser che modifica qualcosa porta `X-CSRF-Token` (doppio
  invio: cookie leggibile + intestazione) — vale anche per le rotte di browser della parte 1 (approvazione,
  cassaforte, pulizia).
- Due dipendenze npm, solo per il server: `@simplewebauthn/server` e `openid-client` (scrivere a mano verifica di
  firme WebAuthn e di token OIDC è il punto dove è più facile sbagliare). Tutto il resto resta con Node.

## Utenti, ruoli, inviti

- **Ruoli**: nome, permessi, limiti. Ruoli di base: «Global admin» (fisso, tutto, nessun limite; non si può togliere
  all'ultimo amministratore attivo) e «User» (5 workspace, 3 dispositivi, 10 GB, tutta la gestione della
  cronologia, tutti i metodi di accesso, 2FA facoltativo) — modificabile.
- Permessi: `history.restore_old`, `history.prune`, `history.retention`; metodi consentiti: `login.password`,
  `login.passkey`, `login.github`, `login.google`, `login.oidc`; `login.require_2fa`.
  Limiti: `max_workspaces`, `max_devices`, `max_storage_bytes` (vuoto = nessun limite).
- **Inviti**: l'amministratore sceglie il ruolo e ottiene un link monouso (valido 7 giorni) da mandare come vuole.
  Chi lo apre sceglie nome utente e password, oppure entra con un metodo esterno consentito dal ruolo.
- **Registrazione** (se aperta): nome utente, password, messaggio facoltativo → in attesa; l'amministratore approva
  (scegliendo il ruolo) o rifiuta. Finché è in attesa non entra.
- L'amministratore può: cambiare ruolo, disattivare/riattivare, azzerare il 2FA, generare un link di
  reimpostazione della password (monouso, 24 ore), revocare dispositivi, eliminare un utente (disattivato subito;
  dopo 7 giorni il server cancella account e repository restic — senza chiave, l'intero archivio dell'utente).
- Vista amministratore in 2a: elenco utenti con ruolo, stato, ultimo accesso, spazio occupato, numero di workspace
  e dispositivi; inviti in sospeso; richieste di registrazione. I dettagli per workspace sono la 2b.

### Dove si applicano i limiti

| Limite / permesso | Punto di controllo |
|---|---|
| `max_devices` | approvazione di un abbinamento (409 `device_limit`) |
| `max_workspaces` | `POST /api/workspaces` (409 `workspace_limit`) |
| `max_storage_bytes` | proxy restic: un caricamento (`POST`) oltre il limite riceve 507 `storage_full`; dimensione del repository ricalcolata al più ogni minuto |
| `history.restore_old` | `GET /api/workspaces/:id/versions/:seq` di una versione diversa dall'ultima (403) |
| `history.prune` | richiesta di pulizia (403) |
| metodi di accesso, 2FA | login e collegamento di identità |

Il client (parte 3) mostra questi errori in una riga.

## Frase di cifratura nel browser

- **Prima volta** («Collega un PC» senza cassaforte): scelta della frase (minimo 12 caratteri, misuratore di
  robustezza), poi il **codice di recupero** mostrato una volta, da confermare scrivendone l'ultimo gruppo prima di
  proseguire.
- **Approvazione di un PC**: come nel mockup; la frase si scrive ogni volta (non viene ricordata dal browser).
- **Frase dimenticata**: si apre la cassaforte con il codice di recupero e si sceglie una frase nuova (stessa
  chiave, ricifrata): `PUT /api/vault` con l'intestazione `If-Match` della versione corrente sostituisce il record.
- **Cambio frase** dal profilo: stessa operazione, con la frase attuale.
- La pagina di approvazione usa `shared/crypto.js` così com'è (WebCrypto).

## Pagine

Inglese e italiano, tema chiaro/scuro (segue il sistema, scelta salvata), tutte responsive.

| Pagina | Chi |
|---|---|
| Procedura guidata | primo avvio |
| Accesso (+ passo 2FA), registrazione, invito, reimpostazione password | tutti |
| Home: i miei workspace (nome, modalità, ultima versione, lucchetto) e i miei dispositivi (rinomina, revoca) | utente |
| Collega un PC: comando da copiare con indirizzo e codice; approvazione; prima frase e codice di recupero | utente |
| Profilo: password, 2FA e codici di riserva, passkey, identità collegate, lingua, frase di cifratura | utente |
| Amministrazione: utenti, ruoli, inviti, registrazioni | Global admin |
| Impostazioni: marchio, ingresso, metodi di accesso, sincronizzazione, indirizzo pubblico | Global admin |

## Frontend

- **Senza build**: HTML, CSS e moduli JavaScript serviti dal server così come sono. Un piccolo modello `html`
  (tagged template) che **escapa ogni valore** per costruzione: nessun `innerHTML` con dati non escapati.
- Router lato client con la History API; ogni pagina un modulo; dizionari `en.json` / `it.json`.
- Un file CSS con i token del mockup (superfici in rilievo e incassate, accento) per chiaro e scuro.
- Accessibilità: controlli veri (`button`, `a`, `label`), focus visibile, contrasto ≥ 4.5:1, bersagli ≥ 44 px.

## Sicurezza HTTP

`Content-Security-Policy: default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self';
frame-ancestors 'none'; base-uri 'none'; form-action 'self'`, `X-Content-Type-Options: nosniff`,
`Referrer-Policy: same-origin`, HSTS quando l'indirizzo pubblico è https. I file del marchio caricati: solo PNG,
SVG, WebP fino a 512 KB; gli SVG vengono serviti con `Content-Security-Policy: sandbox` e come immagine, mai inline.

## Dati (aggiunte al database della parte 1)

`users` (+ password_hash, totp_secret cifrato con una chiave del server in `/data`, backup_codes hash, role_id,
status `active|pending|disabled|deleted`, deleted_at, language, last_login), `roles`, `identities` (provider,
subject, user_id), `passkeys` (credential id, chiave pubblica, contatore, nome), `invites`, `password_resets`,
`login_attempts`, `settings` (chiave/valore: marchio, ingresso, metodi, provider, predefiniti, indirizzo
pubblico), `setup` (codice del primo avvio, hash). Migrazioni idempotenti all'avvio.

## Test

- Unitari: TOTP con i vettori della RFC 6238, scrypt, escaping del modello `html`, calcolo dei permessi.
- API: procedura guidata (codice sbagliato, una sola volta), login con password e 2FA, blocco dopo 5 errori,
  invito, registrazione con approvazione, ruoli e limiti (dispositivi, workspace, spazio sul proxy), CSRF su
  tutte le rotte di browser, ultimo amministratore protetto.
- OIDC con un provider finto locale (discovery, JWKS, token firmato); GitHub con un finto `api.github.com`.
- Passkey: generazione delle opzioni e verifica con un autenticatore software di test.
- Browser: controllo delle pagine principali a 390 px e 1280 px, chiaro e scuro (Playwright, in sviluppo).
- Docker: build dell'immagine e `docker compose up` con il controllo di salute, nella CI Linux.

## Fuori dalla 2a (vanno nella 2b)

Utilizzo e grafici, cronologia delle versioni e ripristino dal browser, impostazioni per workspace (modalità,
esclusioni, conservazione), richiesta di pulizia dal browser, cestino dei workspace (7 giorni), vista
amministratore sui dettagli di ogni workspace, rotazione della chiave.
