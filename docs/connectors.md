# Gateway MCP e harness Claude Code

Questa variante aggiunge due processi indipendenti al core LRP: l'harness
`ClaudeCode`, che implementa `Harness` tramite la CLI ufficiale, e un gateway MCP
Streamable HTTP per usare runner privati da una chat. Il protocollo LRP resta `1.0`.
Antigravity rimane il target Docker predefinito; Codex continua a funzionare con
la configurazione descritta in [codex.md](codex.md).

```text
Chat / client MCP -- HTTPS + OAuth --> gateway MCP :4500
                                          | rete Docker privata + bearer LRP
                                          +--> runner Codex :4100 --> CLI Codex
                                          +--> runner Claude :4100 --> CLI Claude Code
```

Il gateway espone strumenti di dominio, non un proxy GET/POST arbitrario. Gli URL
e i token LRP sono configurati dall'operatore. Le chat non ricevono le credenziali
dei runner o dei provider. I profili di accesso restano nei volumi dei rispettivi
motori e non sono montati nel gateway.

## Claude Code e abbonamento

Il target `claude-code` installa la CLI originale `@anthropic-ai/claude-code`,
fissata a `2.1.312`, e invoca `claude -p --output-format json`. Prima di accettare
una missione verifica `claude auth status --json`: occorrono `loggedIn=true` e
`authMethod=claude.ai`. Un profilo API non viene accettato come alternativa.
L'accesso iniziale richiede il titolare dell'account; le esecuzioni successive
usano il profilo persistente, entro i limiti del proprio piano.

Il catalogo `CLAUDE_MODELS` è un elenco configurato dall'operatore, con default
`sonnet,opus,haiku`. Questi sono alias della CLI, non una scoperta dei modelli
effettivamente abilitati sull'account. L'adattatore offre `reasoning_effort`
`low`, `medium`, `high` e `timeout_seconds` da 1 a 3600, default 600. Adeguare
l'elenco ai modelli e alle opzioni disponibili per il proprio piano.

Il CLI riceve un ambiente tecnico selezionato e le sole variabili dichiarate
dalla missione. I prefissi `CLAUDE_`, `ANTHROPIC_` e `MCP_` sono riservati, come
quelli degli altri harness. Le impostazioni locali del workspace, i server MCP
non dichiarati e le estensioni browser non vengono ereditati. Un eventuale tool
di messaggistica è quello LRP, limitato alle destinazioni della singola esecuzione.

Il profilo risiede in `/data/claude`; `/data/claude-home` è la home del processo.
Il risultato finale JSON viene tradotto nel risultato LRP, con contatori per
modello quando presenti. `total_cost_usd` e `costUSD` sono stime della CLI e non
vengono presentati come spesa effettiva dell'abbonamento. `runUsage=true`,
`accountLimits=false`: questa integrazione non inventa una percentuale di quota.
Timeout e interruzione terminano l'intero gruppo di processi del comando.

Riferimenti ufficiali:

- [Esecuzione non interattiva](https://code.claude.com/docs/en/headless)
- [Autenticazione](https://code.claude.com/docs/en/authentication)
- [Uso del piano Claude con SDK e CLI](https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan)
- [Condizioni per integrazioni e piattaforme ospitate](https://code.claude.com/docs/en/legal-and-compliance)

## Preparazione con Docker Compose

`compose.connectors.yaml` contiene Claude e il gateway. Si collega a una rete
Docker Codex esistente; non avvia, modifica o riavvia quel runner. Per usare
soltanto Claude, rimuovere dalla propria copia la rete esterna `codex`, il suo
segreto e la voce corrispondente in `runners.json`.

Su Linux, dalla cartella del progetto:

```sh
mkdir -p secrets claude-data gateway-data
chmod 700 secrets claude-data gateway-data
(
  set -euC
  umask 077
  openssl rand -hex 32 > secrets/claude_token
  openssl rand -hex 32 > secrets/claude_storage_key
  openssl rand -hex 32 > secrets/gateway_storage_key
  openssl rand -hex 32 > secrets/gateway_login_key
  openssl rand -hex 32 > secrets/gateway_admin_token
)
```

I volumi scrivibili e i segreti devono appartenere all'UID 1000 del container.
Se l'utente host ha un altro UID, assegnare esplicitamente quella proprietà.
Usare `chmod 400 secrets/*` dopo aver creato le chiavi. Non copiare profili o
chiavi in immagini, commit o conversazioni; le directory sono escluse da Git
e dal contesto Docker. Proteggere anche i backup.

Creare `.env`, senza token in chiaro:

```dotenv
MCP_PUBLIC_ORIGIN=https://runner.example.com
CLAUDE_RUNNER_ID=claude1
CODEX_NETWORK=lm-codex1_default
CODEX_TOKEN_PATH=/percorso/privato/token-codex
```

Creare `runners.json`. I percorsi `token_file` sono quelli dentro il gateway:

```json
[
  {"id":"codex","url":"http://runner:4100","token_file":"/run/secrets/codex_token","expectedId":"codex1"},
  {"id":"claude","url":"http://claude:4100","token_file":"/run/secrets/claude_token","expectedId":"claude1"}
]
```

`expectedId` fissa l'identità attesa ed evita di associare archivi a un altro
runner. Permette inoltre di rileggere risultati già raccolti quando il motore
è offline. Gli alias devono essere univoci e le reti non devono contenere
servizi con alias DNS ambigui.

```sh
docker compose -f compose.connectors.yaml -p lm-connectors build
# Una sola sessione iniziale: aprire il link e, se richiesto, incollare il codice.
docker compose -f compose.connectors.yaml -p lm-connectors run --rm --no-deps claude claude auth login --claudeai
docker compose -f compose.connectors.yaml -p lm-connectors up -d
```

Non eseguire due CLI con lo stesso profilo durante il primo accesso. La CLI
ufficiale gestisce il rinnovo delle credenziali; una revoca o un nuovo requisito
di accesso può richiedere un nuovo login. Non serve un operatore per lanciare i
singoli step delle missioni. Gli healthcheck Docker misurano la disponibilità
del server; `list_runners` include separatamente lo stato di login del motore.

## HTTPS e accesso dalla chat

Pubblicare un record DNS verso l'host e configurare il proprio reverse proxy.
Il Compose espone soltanto `127.0.0.1:4500`; nessuna porta dei motori è pubblica.
Esempio di sito Caddy, da aggiungere preservando gli altri siti:

```caddyfile
runner.example.com {
    reverse_proxy 127.0.0.1:4500
}
```

L'endpoint del connettore è `https://runner.example.com/mcp`. Per i client remoti
serve HTTPS pubblico, con lo stesso origin di `MCP_PUBLIC_ORIGIN`. La catena
prevista è un solo proxy locale; `trustProxy` accetta un hop. Non esporre la
porta del gateway direttamente a Internet dietro catene di proxy non fidate.

Per aggiungere una connessione in un client che supporta MCP remoto:

1. Inserire l'URL `/mcp` come server remoto.
2. Usare OAuth con registrazione dinamica del client pubblico, PKCE S256 e
   `token_endpoint_auth_method=none`.
3. Nella pagina del gateway, controllare il dominio di callback e i permessi,
   poi inserire la propria chiave `gateway_login_key`.
4. Chiedere di chiamare `list_runners` e `get_parameters` prima della missione.

La chiave della pagina è del gateway, non la password ChatGPT/Claude. Non
inserirla nel prompt. Per client tecnici fidati è disponibile un bearer
amministrativo separato (`gateway_admin_token`); il browser usa OAuth.

Il gateway pubblica `/.well-known/oauth-protected-resource/mcp` (anche nella
challenge 401), la variante alla radice, e `/.well-known/oauth-authorization-server`.
Consente gli scope `lrp:read` e `lrp:write`, filtrando sia la scoperta sia
l'invocazione degli strumenti. I codici durano 5 minuti e sono monouso; access
token 1 ora, refresh token 30 giorni con rotazione e revoca della famiglia in
caso di riuso. `/oauth/revoke` revoca la famiglia. La pagina di consenso richiede
POST same-origin e un ticket monouso; gli endpoint OAuth applicano un limite di
60 richieste/minuto per IP. I token nel database sono memorizzati come hash.

Le funzionalità delle app dipendono dal piano e dall'interfaccia: la disponibilità
del server non abilita automaticamente strumenti di scrittura su ogni client.
Per Claude, configurare il connettore remoto da un'interfaccia che lo supporta;
la documentazione descrive anche l'uso dei connettori da mobile. Per ChatGPT,
verificare i requisiti correnti del piano e del developer mode; non presumere
che la creazione e l'uso dei connettori personalizzati funzionino su telefono.
Codex CLI può usare lo stesso endpoint tramite la propria configurazione MCP.

- [Connettori remoti Claude](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp)
- [Connettori personalizzati ChatGPT](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt)
- [MCP in Codex](https://developers.openai.com/codex/mcp/)

## Strumenti e flusso quotidiano

| Strumento | Scope | Effetto |
| --- | --- | --- |
| `list_runners` | read | Identità, capacità e stato dei motori configurati |
| `get_parameters` | read | Modelli e parametri ammessi |
| `list_missions`, `list_runs` | read | Elenchi paginati con limit/offset |
| `get_run` | read | Stato corrente, senza ACK |
| `get_result` | read | Archivio già raccolto, con nuovi link agli allegati |
| `publish_mission` | write | Manifest e file diventano un ZIP LRP validato |
| `run_mission` | write | Avvio manuale con request_id stabile |
| `collect_result` | write | Conservazione durevole del risultato e poi ACK |
| `update_mission` | write | Abilitazione, pausa e calendario |

Per una prova manuale, pubblicare con `schedule:null`, poi chiamare `run_mission`.
Per un avvio immediato usare `{ "immediate": true }` alla pubblicazione. Cron,
deadline singola, workspace persistente, variabili e canali seguono il contratto
LRP esistente. Gli strumenti MCP non gestiscono il catalogo segreto delle
variabili o dei canali: configurarlo con il client amministrativo LRP privato.

Esempio di richiesta a una chat collegata:

> Controlla lo stato del runner codex e i suoi parametri. Prepara una missione
> manuale che analizzi questo CSV e generi un report JSON e Markdown. Pubblicala,
> avviala con un UUID nuovo, controlla lo stato e raccogli il risultato completo.

Un calendario installato continua a funzionare con la chat chiusa. Una missione
manuale prosegue sul runner dopo la disconnessione; la chat va riaperta per
leggere il risultato. Non è previsto un messaggio push verso una conversazione
chiusa. La consegna resta nell'Outbox del runner finché il gateway non la raccoglie.

## Integrità, ripristino e confini

- `publish_mission` costruisce un ZIP deterministico, genera l'inventario SHA-256
  e lo passa al parser LRP reale. Versioni immutabili e byte originali cifrati
  restano nello spool SQLite. Una richiesta identica riusa la ricevuta; una
  versione con contenuto diverso viene rifiutata. Dopo una risposta incerta,
  ripetere gli stessi input e la stessa versione, senza cambiare tipo di operazione.
- `run_mission` registra l'intenzione prima del POST. Un retry dello stesso
  `request_id` usa solo GET di riconciliazione; non invia un POST tardivo. Un 404
  dopo un esito incerto richiede una decisione esplicita su una nuova intenzione,
  non un loop automatico che potrebbe duplicare l'effetto.
- `collect_result` controlla identità, percorsi, dimensioni e SHA-256 di tutti
  gli allegati. Salva risultato e byte in una transazione SQLite con WAL e
  `synchronous=FULL`, cifrati AES-256-GCM, prima dell'ACK al runner. Un ACK perso
  viene ripetuto dal contenuto già verificato senza riscaricare file eliminati.
  Chiamate concorrenti per lo stesso run condividono la raccolta in corso.
- I link firmati agli allegati durano un'ora. Sono credenziali di lettura: chi
  riceve il link può scaricare quel file fino alla scadenza. `get_result` ne
  genera di nuovi. I download hanno disposition attachment e no-store.
- Un solo processo possiede la directory dati. I backup devono includere
  `gateway-data`, `claude-data`, chiavi e configurazione, acquisiti a servizi
  fermi o con una procedura SQLite coerente. Perdere la chiave di cifratura
  impedisce di recuperare spool e allegati. Non sostituirla a database esistente.
- Non è implementata una cancellazione automatica degli archivi o dei workspace
  persistenti. Dimensionare e controllare il disco in base alle missioni. Non
  eliminare risultati prima di averne trasferito la custodia e il backup.

Il limite ZIP è 16 MiB; contenuto MCP 24 MiB; gli allegati di un risultato hanno
limite totale 8 MiB e massimo 128 file. I runner devono rimanere privati. Il
gateway è per un proprietario fidato: non è un sistema multi-tenant. Lo scope
write autorizza codice e consumo delle quote del proprio account; approvare
solo client e missioni fidati. Il container limita processi, RAM e accesso
all'host, ma non rende inaccessibile al codice una credenziale montata nello
stesso container del motore. Per domini di fiducia diversi usare istanze e
credenziali separate.

Nel Compose ciascun motore ha concorrenza 1; Claude ha tetto 768 MiB/0,75 CPU,
il gateway 256 MiB/0,25 CPU. Aggiunti ai 768 MiB/1 CPU del Compose Codex,
i tetti sommano 1792 MiB e 2 CPU. Restano da considerare sistema operativo,
database e altri servizi dell'host. Il tetto non è una garanzia per missioni
arbitrarie: script voluminosi possono esaurirlo. Root filesystem in sola lettura,
utente non root, tutte le capability rimosse, no-new-privileges, tmpfs limitati
e log ruotati sono impostati nel Compose.

## Verifica e aggiornamento

```sh
npm ci --no-audit --no-fund
npm test
docker build --target claude-code -t lm-runner:claude-test .
docker run --rm lm-runner:claude-test claude --version
docker build --target mcp-gateway -t lm-runner:mcp-test .
```

I test non richiedono account provider: usano CLI simulate e il vero core LRP.
Coprono l'adattatore Claude, timeout, ambiente, tool run-scoped e contatori;
OAuth PKCE, ticket, rotazione/replay dei token, scope, ZIP deterministici, spool
cifrato, ACK perso dopo restart, allegati corrotti, riconciliazione senza POST
duplicati e trasporto MCP reale. Restano necessari login e una missione reale
per verificare il piano provider e la configurazione del proprio host.

Per aggiornare: eseguire i test, ricompilare, conservare i volumi, poi
`docker compose -f compose.connectors.yaml -p lm-connectors up -d`.
Per rollback usare le immagini precedenti senza rimuovere i volumi. Non eseguire
due istanze sullo stesso database. Non è necessario cambiare i runner esistenti.
