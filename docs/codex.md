# Runner Codex con accesso ChatGPT

Il target Docker `codex` usa lo stesso server LRP, scheduler, archivio SQLite e Outbox
del runner Antigravity. L'adattatore implementa `Harness`; non cambia il formato dei
pacchetti o il protocollo HTTP. La versione LRP resta `1.0`.

Codex CLI è fissato a `0.171.0`; la base Node 26 è fissata al digest già usato dal
progetto. Il target Antigravity e il suo comando di avvio restano disponibili.
Non è necessaria una chiave API OpenAI. Questo adattatore richiede esplicitamente
un account ChatGPT: `account/read` verifica il tipo e ogni invocazione forza
`forced_login_method="chatgpt"`. I limiti del piano continuano ad applicarsi.

## Preparazione e primo accesso

Sulla macchina Linux con Docker e Compose:

```sh
docker build --target codex -t lm-runner:codex .
mkdir -p secrets
chmod 700 secrets
(
  set -euC
  umask 077
  openssl rand -hex 32 > secrets/lrp-token
  openssl rand -hex 32 > secrets/lrp-storage-key
)
export LRP_TOKEN_PATH="$PWD/secrets/lrp-token"
export LRP_STORAGE_KEY_PATH="$PWD/secrets/lrp-storage-key"
export RUNNER_ID=codex1
docker compose -f compose.codex.yaml -p lm-codex1 up -d
docker compose -f compose.codex.yaml -p lm-codex1 exec runner codex login --device-auth
```

I file dei segreti devono essere leggibili dall'UID 1000 del container. Su un host
in cui l'utente che li ha creati ha un altro UID, assegnare esplicitamente la proprietà
appropriata mantenendo permessi privati. Non inserire i file nel repository.

Il login avviene una volta dal browser dell'utente. Il codice dispositivo richiede
che il workspace consenta questa modalità. Se è disabilitata, usare un altro flusso
di autenticazione consentito dal proprio amministratore, descritto nella
[documentazione ufficiale](https://developers.openai.com/codex/auth/#login-on-headless-devices).
Una cache di login ChatGPT ottenuta lecitamente su una macchina con browser può
essere importata in un runner fidato tramite stdin, senza stamparne il contenuto:

```sh
cat /percorso/privato/auth.json |
  docker compose -f compose.codex.yaml -p lm-codex1 exec -T runner sh -c 'umask 077; cat > "$CODEX_HOME/auth.json"'
docker compose -f compose.codex.yaml -p lm-codex1 exec runner codex login status
```

L'importazione è per un'istanza dedicata: conservare il profilo aggiornato su quel
volume, senza risincronizzare continuamente cache da altri client. `auth.json`
contiene credenziali e va protetto come una password.

Il volume `runner-data` conserva `/data/runner` (database e Outbox), `/data/missions`
(progetti persistenti) e `/data/codex` (profilo ChatGPT). La chiave AES dei secret LRP
è montata separatamente dal volume. Conservare la stessa identità, chiave e volume
durante gli aggiornamenti. Un database proveniente da un'altra implementazione LRP
non va copiato sopra questo schema.

## Servizio sempre in ascolto

Compose usa `restart: unless-stopped`, init per i processi figli e 30 secondi per lo
spegnimento ordinato. Il server resta attivo fra le missioni; ogni esecuzione avvia
un processo Codex non interattivo con un timeout finito. Non occorre tenere aperti
il client o una sessione SSH dopo la conferma di pubblicazione.

Il controllo Docker verifica l'API autenticata `/v1/info`, senza consumare un run
del modello. È un controllo di vitalità del servizio. La disponibilità dell'harness
si legge separatamente in `/v1/health`: `ready`, `login_required`, `unavailable` o
`unknown`. Anche con un problema dell'harness i risultati precedenti restano ritirabili.
Docker riavvia un processo terminato, ma non rinnova un login revocato e non elimina
i limiti del piano. La sola marcatura Docker `unhealthy` non provoca un riavvio.

La configurazione di esempio limita il runner a 768 MiB e una CPU, una sola esecuzione
contemporanea, root filesystem in sola lettura e `/tmp` da 256 MiB. I log Docker ruotano.
Il limite va dimensionato per le missioni reali: build o dataset più grandi possono
richiedere più memoria e spazio. La Outbox conserva i file fino all'ACK; il client
deve ritirarli e l'operatore deve controllare lo spazio del volume.

L'API è pubblicata solo su `127.0.0.1:4101` nell'esempio. Per accesso remoto usare
un tunnel SSH oppure un proxy HTTPS autenticato. Non esporre direttamente in rete
un endpoint HTTP con `TLS_PROXY=1`. Il token è richiesto anche per i download.

## Parametri e missioni

`/v1/parameters` legge `model/list` dall'App Server locale di Codex. Le opzioni
provengono dal catalogo dell'account e vengono riutilizzate per massimo 60 secondi.
`?model=...` aggiorna gli effort per il modello selezionato. `CODEX_MODELS`, separato
da virgole, può limitare il catalogo a livello di deployment.

```json
{
  "model": "ID_RESTITUITO_DAL_RUNNER",
  "reasoning_effort": "EFFORT_RESTITUITO_PER_QUEL_MODELLO",
  "timeout_seconds": 600
}
```

`model` è obbligatorio. `reasoning_effort` è facoltativo e validato contro il modello.
`timeout_seconds` ammette 1–3600. Un pacchetto non può cambiare la modalità di sandbox,
i permessi di esecuzione o le impostazioni amministrative del runner.

Il runner accetta fino a 32 KiB (32.768 byte UTF-8) nel file indicato da `agent`.
Se il file supera il limite, la pubblicazione risponde con HTTP 422 e il runner
conserva l’eventuale versione già installata. A ogni run l’adattatore rigenera `AGENTS.override.md`
nella radice del workspace con l’intero agente pubblicato. Comunica missione, skill,
input e convenzioni LRP e avvia `codex exec` con approvazioni `never`, configurazione
utente e regole ignorate, workspace esplicito ed esecuzione effimera. Il login resta
nel profilo dedicato. I parametri del deployment vengono passati esplicitamente.
I file `output/` e l'eventuale `result.json` sono raccolti dal core LMR come per gli
altri harness. I workspace persistenti conservano gli altri file fra i run.

## Isolamento, ambiente e tool

`CODEX_SANDBOX_MODE=container` è il default dell'immagine: Codex usa `danger-full-access`
all'interno del confine Docker senza richiedere conferme umane. Fuori dal container
l'adattatore usa `workspace-write` per default. Il pacchetto non può scegliere questa
opzione. Non montare socket Docker o directory sensibili dell'host nel runner.

Sono missioni fidate: gli script condividono l'UID del server e possono accedere ai
file leggibili da quell'utente, incluso `/data`. Il container non separa il filesystem
dell'harness da quello del core. Usare istanze e volumi distinti per gruppi con fiducia
diversa. Non dichiarare di avere isolamento forte fra missioni ostili nella stessa istanza.

L'ambiente dei processi Codex contiene una lista esplicita di variabili tecniche e le
sole variabili dichiarate nella missione. Esclude token amministrativi LRP, chiavi di
cifratura e chiavi API del deployment. Sulle istanze Codex il prefisso `CODEX_` è riservato sia come origine
sia come destinazione delle variabili gestite tramite LRP.

I canali Telegram del core sono accessibili tramite un server MCP loopback temporaneo
per run. L'adattatore configura `invia_messaggio` con una credenziale effimera. Non
trasmette a Codex token del bot o credenziali amministrative. Il core applica i permessi
della missione e le revoche; il server MCP viene chiuso al termine del processo.

## Consumi e diagnostica

`runUsage` raccoglie i contatori JSONL `turn.completed`, inclusi token di input, output
e input in cache. Ogni evento viene contato una volta. Non vengono inventati importi
monetari per i run eseguiti con abbonamento. Una consegna fallita con contatori ha
copertura parziale. I contatori assenti vengono omessi.

`accountLimits` traduce `account/rateLimits/read`, conservando le finestre e distinguendo
un dato mancante da un residuo zero. Le letture vengono riutilizzate per massimo 60 secondi.
Una quota può essere condivisa con gli altri client dello stesso account.

Gli errori del processo sono sintetici. Il runner non salva stdout completo o stderr
del modello, che possono contenere output di comandi e dati riservati. Timeout,
spegnimento e output eccessivo terminano il gruppo di processi. Un run attivo dopo
un arresto improvviso viene recuperato dal core come `interrupted` e consegnato in Outbox.

## Test e limiti

```sh
npm ci
npm test
# Alternativa interamente in Docker, senza account provider:
docker build -f Dockerfile.test -t lm-runner:tests .
docker run --rm --memory 768m --cpus 1 lm-runner:tests
```

La fixture Codex simula App Server e CLI senza rete provider. Verifica discovery,
effort, autenticazione, ambiente, Unicode frammentato fra chunk, contatori, timeout,
errori, spegnimento, allegati e invio MCP. La suite include tutti i test originali
Antigravity e del core. Il workflow PR compila e prova anche l'immagine Codex.

La prova riportata nella PR originale su Linux amd64 con Docker e un login ChatGPT reale ha eseguito due run
con `gpt-6.2-sol`: il primo avviato dal cron, il secondo manualmente. Uno script Python
fidato ha incrementato un contatore SQLite da 1 a 2 nello stesso workspace persistente,
ricevuto una variabile sintetica e prodotto allegati di testo e binari. Fra i run è
stato riavviato il solo runner; il primo risultato e i suoi allegati erano ancora in
Outbox. Il client ha verificato gli hash e salvato entrambi prima dell'ACK. Sono stati
letti i consumi attribuiti ai run e le finestre reali dell'account. Non sono stati
inviati messaggi Telegram reali: il percorso MCP è coperto dalla fixture.

Per una prova semplice su un account già autenticato usare `examples/make-mission.mjs`
con un modello restituito da `/v1/parameters`, poi seguire pubblicazione, avvio e
ritiro del README. Conservare lo ZIP originale per i retry. Le prove reali consumano
la quota dell'account e vanno avviate deliberatamente, non in CI.

Il workflow di pubblicazione sui tag Git di release comprende il target `codex` per Linux ARM64.
Quando seleziona questo target genera i tag `ghcr.io/caporro/lmr:codex`,
`ghcr.io/caporro/lmr:codex-<SHA>` e `ghcr.io/caporro/lmr:codex-<tag Git>`. Per usare l’immagine pubblicata, impostare
`LMR_IMAGE` su uno di questi tag e avviare il servizio Compose con `--no-build --pull always`.
