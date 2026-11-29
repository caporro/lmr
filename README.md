# lm-runner

Runner autonomo per il protocollo LRP v1. Un client pubblica un pacchetto ZIP con missione, agente, skill e allegati. Il runner conserva la versione ricevuta, esegue le scadenze sul proprio calendario e conserva i risultati fino alla conferma di ritiro. Per avviare o ritirare una missione basta un client HTTP con il token dell’istanza.

## Variante Codex

Il target Docker `codex` aggiunge un harness Codex CLI con login ChatGPT allo stesso core LRP.
Supporta catalogo modelli ed effort, missioni non interattive, calendario, workspace persistenti,
ambiente della missione, tool Telegram del core, consumi e quote dell'account.
Per build, login, servizio persistente, isolamento e test vedere [Runner Codex](docs/codex.md).
La configurazione di esempio è in `compose.codex.yaml`.

## Un container per runner

Una singola immagine contiene il server LRP, lo scheduler e l’harness scelto in fase di build. Il servizio `runner` esegue ogni missione avviando la CLI come processo locale e fornendole gli strumenti per il workspace della missione. Il target `antigravity` include Antigravity CLI (`agy`) 1.5.14, verificata tramite SHA-512. Il target `copilot` include GitHub Copilot CLI 1.0.114 e Microsoft Copilot SDK 2.0.1. Il target `pi` include Pi CLI 1.6.0 e usa le API a consumo. Il target `codex` include Codex CLI 0.171.0 e usa il login ChatGPT.

Un solo volume, `runner-data`, è montato in `/data`. Le nuove istanze conservano SQLite in `/data/runner/`, i progetti persistenti in `/data/missions/` e il profilo di Antigravity in `/data/antigravity/`. Copilot usa `/data/copilot/` e Codex usa `/data/codex/`. Antigravity e Copilot conservano il portachiavi Linux e il materiale per sbloccarlo nel profilo del proprio harness. Chi amministra il volume può accedere a quelle credenziali. Usare un volume dedicato per ogni istanza attiva.

Il runner richiede un unico segreto di configurazione, `LRP_TOKEN`. Ogni client che lo presenta ha accesso alle missioni e ai risultati dell’istanza. Ogni harness ha credenziali proprie per accedere al provider. Lo stack comune usa TypeScript, Node.js 26, Fastify e SQLite. Per aggiungere un harness, implementare `Harness` in `src/contract.ts`, passarlo a `startRunner()` nell’entrypoint della variante e aggiungere il relativo target al Dockerfile.

## Runner Antigravity e piani Google

LMR esegue le missioni invocando la CLI ufficiale di Google con `agy -p`. L’operatore sceglie l’account durante il login nella CLI. La CLI gestisce l’autenticazione e LMR riusa la sessione aperta dall’operatore.

Google documenta `agy -p` per script diretti e pipeline CI. Per i piani personali, inclusi Google AI Pro e Ultra, indica che l’integrazione della CLI come motore di un’applicazione terza non è supportata. LMR usa la CLI in questo modo. Per Gemini Enterprise e le offerte aziendali indicate nei termini di Antigravity si applica l’accordo dell’organizzazione. Verifica con l’amministratore se copre questo utilizzo. [FAQ di Antigravity sull’uso della CLI](https://antigravity.google/docs/faq/#can-i-use-antigravity-cli-headless-mode-in-third-party-coding-agents-or-automate-account-switching) · [Termini di Antigravity](https://antigravity.google/terms)

Puoi [costruire l’immagine Antigravity in locale](#build-locale-di-antigravity) dai sorgenti di LMR. La build scarica da Google il binario ufficiale per l’architettura scelta, ne verifica lo SHA-512 e lo include nell’immagine locale. Le condizioni del piano si applicano anche a questa installazione.

## Runner Pi con API key

Costruisci una sola immagine con `docker build --target pi -t lm-runner:pi .`. Ogni istanza usa un file di ambiente privato, un nome progetto Compose, un volume e una porta propri. Esempio di configurazione per `.env.pi-personale` (permessi 0600):

```dotenv
COMPOSE_PROJECT_NAME=lm-pi-personale
RUNNER_ID=pi-personale
LRP_PORT=4111
LMR_IMAGE=lm-runner:pi
LRP_TOKEN=<token LRP dell'istanza>
LRP_PI_API_KEY=<chiave API OpenAI>
```

```sh
docker compose --env-file .env.pi-personale -f compose.yaml -f compose.pi.yaml up -d --pull never runner
```

Per OpenAI basta `LRP_PI_API_KEY`. `GET /v1/parameters` restituisce in `parameters.model.options` il catalogo che il Pi installato nell’immagine espone via RPC con `get_available_models` per quel provider. La lettura è locale e il runner la conserva per 60 secondi. La prima inferenza verifica l’accesso effettivo della chiave al modello.

Per limitare la scelta, imposta ad esempio `LRP_PI_MODELS=gpt-5.4-mini`. Il filtro accetta ID separati da virgole. Se manca o è vuoto, il runner espone l’intero elenco. Se nessun ID corrisponde, l’endpoint restituisce HTTP 503 con `models_unavailable`. La validazione delle missioni usa lo stesso elenco. Ogni missione specifica un modello e può impostare `timeout_seconds` (1–3600, default 600).

Per il gateway usa un secondo file con identità, credenziali e porta distinte. Imposta `LRP_PI_BASE_URL` alla base API (incluso il percorso richiesto, ad esempio `/v1`), `LRP_PI_API` a `openai-completions` o `openai-responses` e `LRP_PI_GATEWAY_MODELS` agli ID del provider personalizzato di Pi, separati da virgole. Il gateway riceve la chiave con autenticazione Bearer. Per migrare una configurazione gateway precedente, sposta gli ID in `LRP_PI_GATEWAY_MODELS`. Usa `LRP_PI_MODELS` solo per filtrare quel catalogo.

Ogni esecuzione apre una sessione RPC temporanea con file e strumenti MCP limitati al workspace della missione. Gli script in `package/` e `scripts/` passano dallo stesso `run_script` di Copilot, con le variabili della missione e i permessi Linux del runner. La chiave del modello entra nel processo Pi. Le skill LRP sono lette dal pacchetto anche senza frontmatter. I file in `output/` e `result.json` seguono le regole LRP comuni.

Pi esporta i token disponibili per run, inclusi i contatori osservati prima di un’interruzione. Per OpenAI un importo positivo calcolato dal catalogo di Pi è marcato come stima; per il gateway si esportano i token. La capacità `accountLimits` è disattivata. Il test con la CLI reale usa un provider simulato su loopback: dopo la build, eseguire `LRP_TEST_PI_BIN=/percorso/assoluto/pi node --test test/pi.test.mjs`.

## Runner Copilot e login da browser

Per provare il target dal checkout, crea un’istanza Compose dedicata. Il file di ambiente seguente assegna alla nuova istanza una porta, un’identità, un volume e due chiavi propri.

```sh
docker build --target copilot -t lmr-copilot:local .
(
  set -euC
  umask 077
  printf 'COMPOSE_PROJECT_NAME=lm-cop1\nRUNNER_ID=cop1\nLRP_PORT=4110\nLMR_IMAGE=lmr-copilot:local\nLRP_TOKEN=%s\nLRP_SECRETS_KEY=%s\n' \
    "$(openssl rand -hex 32)" "$(openssl rand -hex 32)" > .env.copilot
)
docker compose --env-file .env.copilot up -d --pull never runner
docker compose --env-file .env.copilot exec runner copilot login --device-code
```

Apri l’indirizzo GitHub mostrato nel terminale, anche dal browser di un altro computer. Inserisci il codice, scegli l’account con accesso a Copilot e conferma. Attendi la conferma nel terminale. Il runner legge lo stesso profilo della CLI a ogni nuova esecuzione. Riusa il file di ambiente e il volume Compose dopo un riavvio o un aggiornamento. [Login GitHub Copilot da terminale](https://docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli/authenticate-copilot-cli)

```sh
. ./.env.copilot
base="http://127.0.0.1:$LRP_PORT"
auth="Authorization: Bearer $LRP_TOKEN"
curl -fsS -H "$auth" "$base/v1/health"
curl -fsS -H "$auth" "$base/v1/parameters"
```

Prima del login lo stato dell’harness è `login_required`. Dopo l’autorizzazione, `ready` indica che il runtime riesce anche a leggere il catalogo dei modelli. Per provare una missione usa la procedura «Pubblicare ed eseguire una missione» più sotto. Il workflow di pubblicazione produce i tag `ghcr.io/caporro/lmr:copilot` e `ghcr.io/caporro/lmr:copilot-<SHA>`. Per usare un tag pubblicato sulla VM impostalo in `LMR_IMAGE` e avvia Compose con `--pull always`.

Per ogni run l’adattatore avvia un runtime SDK su stdio e passa le istruzioni di `agent` alla sessione. Il tool `run_script` esegue file in `package/` o `scripts/` tramite Node, Python, sh o bash e riceve le variabili dichiarate dalla missione. Gli script girano come utente del container e devono essere fidati. Copilot può usare i tool per i file del workspace e, se la missione lo prevede, `lrp-invia_messaggio` per Telegram. I consumi provengono dagli eventi per modello e le quote da `account.getQuota`. [SDK TypeScript](https://github.com/microsoft/copilot-sdk/tree/main/nodejs) · [Metriche](https://github.com/microsoft/copilot-sdk/blob/main/docs/features/usage-and-billing.md)

## Pubblicazione delle immagini su GHCR

GitHub Actions esegue i test sulle pull request. La pubblicazione su GHCR parte quando viene inviato un nuovo tag Git nel formato `vMAJOR.MINOR.PATCH`, per esempio `v0.2.0`. Il workflow verifica il commit del tag e pubblica per `linux/arm64` le immagini interessate dalle modifiche successive all’ultima esecuzione di pubblicazione riuscita. Per il primo tag usa come riferimento l’ultima esecuzione riuscita su `main`. In assenza di storico costruisce tutte le immagini.

Una modifica a un adapter seleziona la sua immagine, `workspace-tools.ts` seleziona Pi e Copilot e una modifica al runtime comune seleziona tutti i runner. Se il tag comprende solo documentazione, test, esempi o file Compose, il workflow esegue soltanto i test. Il riepilogo elenca i target selezionati. Ogni immagine pubblicata riceve il tag mobile dell’harness, il tag con lo SHA e quello con la versione, per esempio `ghcr.io/caporro/lmr:antigravity-v0.2.0`. Le release vengono pubblicate una alla volta. Per fissare un’immagine si può usare anche il digest riportato nel riepilogo.

Se usi un’immagine precompilata dal pacchetto privato, sulla VM basta copiare `compose.yaml` e accedere a GHCR come utente che esegue Docker. Al prompt della password incolla un personal access token GitHub **classic** con `read:packages`, associato a un account con accesso in lettura al pacchetto. [Autenticazione GHCR](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-container-registry#authenticating-to-the-container-registry)

```sh
docker login ghcr.io -u NOME_UTENTE_GITHUB
```

## Primo accesso da una VM senza browser

Connettersi alla VM via SSH. Nella cartella che contiene `compose.yaml`, preparare il file `.env` una volta. Sul sistema ospite servono Docker con Compose, una shell e OpenSSL. Il comando protegge il file da sovrascritture.

```sh
(
  set -euC
  umask 077
  token=$(openssl rand -hex 32)
  storage_key=$(openssl rand -hex 32)
  printf 'COMPOSE_PROJECT_NAME=lm-agy1\nRUNNER_ID=agy1\nLRP_PORT=4100\nLRP_TOKEN=%s\nLRP_SECRETS_KEY=%s\n' "$token" "$storage_key" > .env
)
```

### Build locale di Antigravity

Dalla radice del repository, sulla macchina che eseguirà il runner, esegui la build del target `antigravity`.

```sh
docker build --target antigravity -t lm-runner:antigravity .
```

Aggiungi `LMR_IMAGE=lm-runner:antigravity` al file `.env` appena preparato. Avvia il runner usando l’immagine locale.

```sh
docker compose up -d --pull never runner
```

Se invece hai scelto l’immagine precompilata, usa il file `.env` iniziale e, dopo il login a GHCR, avvia il runner con `docker compose up -d --pull always runner`.

### Login Google

Con il runner avviato, accedi dalla CLI ufficiale.

```sh
docker compose exec runner agy acp --login
```

1. Copiare il link mostrato nel terminale della VM e aprirlo nel browser del proprio computer.
2. Selezionare l’account Google previsto per questa istanza e completare l’autorizzazione. Per la scelta dell’account vedere [Runner Antigravity e piani Google](#runner-antigravity-e-piani-google).
3. Copiare il codice di autorizzazione e incollarlo nel terminale SSH in attesa. La CLI accetta anche l’intero URL finale dalla barra degli indirizzi del browser. Premere Invio.
4. Verificare l’account con `docker compose exec runner agy models`. L’elenco dei modelli indica che una nuova invocazione della CLI può usare la sessione.

Il comando di login opera nel container già in esecuzione. La macchina con il browser può essere diversa dalla macchina che ospita il runner. [Login da terminale Antigravity](https://antigravity.google/docs/ide/extensions/acp)

**Durata della sessione.** Durante il normale utilizzo la CLI riusa il profilo e rinnova l’accesso tramite OAuth. Google può revocare l’autorizzazione o richiedere un nuovo accesso. Tra le cause documentate per i refresh token c’è il mancato utilizzo per sei mesi. Questo termine riguarda l’inattività del token. Se `agy models` chiede di autenticarsi di nuovo, ripetere il comando di login nello stesso container. Mantenere il volume `runner-data` anche durante gli aggiornamenti. Il token LRP resta valido finché l’operatore lo cambia. [OAuth di Google e scadenza dei refresh token](https://developers.google.com/identity/protocols/oauth2#expiration)

Per controllare l’API dalla VM:

```sh
. ./.env
base="http://127.0.0.1:$LRP_PORT"
auth="Authorization: Bearer $LRP_TOKEN"
curl -fsS -H "$auth" "$base/v1/health"
curl -fsS -H "$auth" "$base/v1/parameters"
```

La configurazione Compose espone la porta su loopback. Per collegare un client remoto tramite HTTPS, configurare un reverse proxy oppure `TLS_CERT_FILE` e `TLS_KEY_FILE` sul runner.

### Tre account sulla stessa VM

Usa lo stesso `compose.yaml` e un progetto Compose per ciascun account. Prepara un file per progetto, ad esempio `~/.config/lm-runner/lm-agy2.env`, con `RUNNER_ID`, `LRP_PORT`, `LRP_TOKEN` e `LRP_SECRETS_KEY` distinti come nell’esempio di primo accesso. Compose crea un volume `<progetto>_runner-data` per ciascuno. Per aggiornare un runner già installato riusa il suo nome di progetto, la porta, il file di ambiente e le chiavi originali.

Se il primo runner è già attivo, avvia gli altri due dalla cartella del Compose con i rispettivi file di ambiente. L’esempio usa l’immagine da GHCR. Per la build locale imposta `LMR_IMAGE=lm-runner:antigravity` in ciascun file e usa `--pull never`.

```sh
for progetto in lm-agy2 lm-agy3; do
  (
    set -a
    file="$HOME/.config/lm-runner/$progetto.env"
    . "$file" || exit 1
    docker compose -f compose.yaml --env-file "$file" -p "$progetto" up -d --pull always runner
  ) || break
done
```

Al primo avvio esegui `docker exec -it lm-agy2-runner-1 agy acp --login`, poi ripeti per `lm-agy3-runner-1` selezionando l’altro account Google. Docker riutilizza i layer dell’immagine scaricata per tutti i progetti.

### Aggiornamento dal layout a due volumi

Prima di avviare la nuova immagine, arrestare l’istanza precedente dalla sua configurazione Compose. Conservare lo stesso progetto e il volume `runner-data`. Il runner apre automaticamente il database preesistente alla radice del volume, insieme al WAL e al lock.

Per trasferire un login già configurato, montare il vecchio volume del profilo in sola lettura per un’importazione una tantum. Esempio per il progetto Compose `lm-agy1`, dalla nuova configurazione:

```sh
docker pull ghcr.io/caporro/lmr:antigravity
docker volume inspect lm-agy1_agy-home lm-agy1_runner-data >/dev/null &&
docker run --rm --entrypoint import-antigravity-home \
  --mount type=volume,src=lm-agy1_agy-home,dst=/legacy-home,readonly \
  --mount type=volume,src=lm-agy1_runner-data,dst=/data ghcr.io/caporro/lmr:antigravity
```

Dopo un’importazione riuscita avviare `docker compose up -d --remove-orphans` e verificare con `docker compose exec runner agy models`. L’importazione copia il profilo in blocco e si ferma se esiste già una destinazione. Il volume di origine resta disponibile. Per una nuova installazione basta la procedura di primo accesso.

## Esecuzione senza Compose

L’immagine si può avviare direttamente con `docker run` o in un Pod Kubernetes. Impostare `RUNNER_ID` e `LRP_TOKEN`, configurare TLS diretto oppure `TLS_PROXY=1` dietro un proxy TLS e montare il volume persistente in `/data`. In Kubernetes usare un solo Pod attivo per identità e archivio SQLite, con il volume scrivibile dall’UID 1000 e `/tmp` scrivibile. Per il login nel Pod eseguire `kubectl exec -it <nome-pod> -- agy acp --login`. La procedura nel browser è identica.

## Pubblicare ed eseguire una missione

Con Node.js 26, `zip`, `curl`, `jq` e le variabili `base` e `auth` definite sopra, l’esempio sceglie un modello dal catalogo del runner. Il modello effettivo viene salvato nel pacchetto. Conservare lo stesso ZIP per ritentare una pubblicazione di esito incerto.

```sh
model=$(curl -fsS -H "$auth" "$base/v1/parameters" | jq -er '.parameters.model.options[0]')
dir=$(mktemp -d)
node examples/make-mission.mjs "$model" "$dir/mission.zip"
curl -fsS -H "$auth" -H 'Content-Type: application/zip' \
  --data-binary "@$dir/mission.zip" "$base/v1/missions"
request=$(node -p 'crypto.randomUUID()')
run=$(curl -fsS -H "$auth" --json "{\"request_id\":\"$request\"}" \
  "$base/v1/missions/example/run" | jq -er .run_id)
curl -fsS -H "$auth" "$base/v1/runs/$run"
```

Questa missione chiede all’agente di leggere un file, rispondere con il testo trovato e consegnare `receipt.txt`. Per un run concluso, acquisire il risultato in una cartella persistente della propria Inbox. Il blocco seguente verifica la consegna attesa per questo esempio e invia l’ACK dopo il salvataggio. Un client generico ripete la verifica per ogni allegato.

```sh
(
  set -eu
  inbox="inbox/$RUNNER_ID/$run"
  mkdir -p "$inbox"
  curl -fsS -H "$auth" "$base/v1/runs/$run" -o "$inbox/result.json"
  jq -e '.status == "succeeded" and (.attachments | length) == 1 and .attachments[0].name == "receipt.txt"' "$inbox/result.json" >/dev/null
  path=$(jq -er '.attachments[0].download_path' "$inbox/result.json")
  curl -fsS -H "$auth" "$base$path" -o "$inbox/receipt.txt"
  node --input-type=module - "$inbox" <<'JS'
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
const dir = process.argv[2];
const file = readFileSync(dir + "/receipt.txt");
const [meta] = JSON.parse(readFileSync(dir + "/result.json")).attachments;
if (file.length !== meta.size_bytes || createHash("sha256").update(file).digest("hex") !== meta.sha256) process.exit(1);
JS
  curl -fsS -H "$auth" --json "{\"run_id\":\"$run\"}" "$base/v1/outbox/ack"
)
```

## Modalità di avvio e workspace

### Ambiente di una missione

Il manifest può dichiarare fino a 64 variabili, per esempio:

```json
{ "env": { "JIRA_API_TOKEN": "$JIRA_TOKEN", "ONE_TIME_TOKEN": "valore-di-esempio", "DOLLAR_TEXT": "$$TOKEN" } }
```

Lo script legge `JIRA_API_TOKEN` dal proprio ambiente. Solo una stringa intera del tipo `$NOME` richiama una variabile del runner. Due dollari iniziali rappresentano un dollaro letterale. Tutte le altre stringhe sono letterali, incluso `abc$123`. I valori risolti non vengono espansi di nuovo. Il nome ammette lettere ASCII, cifre e underscore, con lettera o underscore iniziale. Il runner riserva le variabili amministrative e di controllo dei processi, tra cui `LRP_*`, `PATH`, `HOME` e `NODE_OPTIONS`.

La base Docker comprende i nomi elencati in `LRP_ENV_ALLOW` (separati da virgole) ed effettivamente passati nel container. Un valore salvato via API ha precedenza ed è subito disponibile ai prossimi run. È possibile creare via API anche un nome assente nella base. L'operazione non modifica l'ambiente del processo server o di un run già avviato.

| Operazione autenticata | Effetto |
| --- | --- |
| `GET /v1/environment` | Restituisce `items` con `name` e `source` (`container` o `override`). |
| `PUT /v1/environment/JIRA_TOKEN` con `{"value":"…"}` | Crea o sostituisce il valore. Risponde 204 a salvataggio completato. |
| `DELETE /v1/environment/JIRA_TOKEN` | Rimuove la sovrascrittura e ripristina la base Docker se presente. Risponde 204 anche se manca la sovrascrittura. |

Per il primo token sulla VM, il comando seguente usa la variabile locale già esportata e invia il JSON su stdin:

```sh
node -e 'const value = process.env.JIRA_TOKEN; if (!value) process.exit(1); process.stdout.write(JSON.stringify({value}))' |
  curl --fail-with-body -X PUT -H "$auth" -H 'Content-Type: application/json' --data-binary @- "$base/v1/environment/JIRA_TOKEN"
```

`LRP_SECRETS_KEY` è la chiave di cifratura del deployment (32 byte casuali in formato esadecimale). Conservarla separatamente dal volume e riutilizzarla dopo un riavvio. Serve per salvare gli override e i pacchetti con valori letterali. I runner già configurati possono aggiungerla una volta al deployment. Il server supporta i riferimenti a variabili Docker anche senza questa chiave. In `/v1/info`, `missionEnvironment` e `secretStorage` sotto `capabilities` dichiarano rispettivamente il supporto a `env` e alla conservazione dei segreti. Un'operazione che richiede la chiave assente riceve 503.

All'ammissione di ogni run il runner fissa i valori correnti. Un riferimento mancante restituisce 409 `missing_variable` per un avvio manuale o una pubblicazione immediata. Cron e avvio a data saltano l'occorrenza e indicano il nome mancante in `last_skipped`. Una pubblicazione manuale, cron o a data può quindi precedere la configurazione via API. Nel dettaglio missione i riferimenti restano leggibili e i letterali appaiono come `null`. Il client deve proteggere il proprio ZIP originale. Nel runner i pacchetti con letterali e gli override sono cifrati con AES-256-GCM. I valori dichiarati sono destinati agli script fidati del run. Se testo, dati o allegati contengono accidentalmente il valore esatto, il runner scarta la consegna e registra un fallimento. Le copie trasformate o scritte da uno script nel workspace o su sistemi esterni restano responsabilità della missione.

### Telegram per le missioni

Il runner dichiara `telegram` in `capabilities.outboundChannels`. Una missione può includere le chat nel manifest e selezionare altre destinazioni da un catalogo opzionale. Questo estratto usa una chat privata locale e un gruppo registrato nel catalogo.

```json
{
  "channels": {
    "bot_triage": {
      "type": "telegram",
      "token": "$TELEGRAM_TOKEN",
      "destinations": {
        "personale": { "name": "Claudio", "chat_id": "12345678" }
      }
    }
  },
  "allowed_destinations": ["gruppo-supporto"]
}
```

Con il solo campo `channels` puoi pubblicare anche su un catalogo vuoto. Al posto di `$TELEGRAM_TOKEN` puoi inserire il token direttamente nello ZIP. In questo caso il runner richiede `LRP_SECRETS_KEY`, cifra il pacchetto e restituisce `null` al posto del token nelle API di lettura. Per un riferimento valgono le regole di `$NOME` descritte sopra. Il token del canale serve al servizio Telegram del runner e non occorre dichiararlo in `env` per l’agente.

Per registrare il gruppo dell’esempio configura una volta il bot e la destinazione con le API autenticate. Sostituisci i numeri di esempio con gli ID delle tue chat. Il gruppo deve consentire al bot di scrivere e per una chat privata il destinatario deve aver già avviato il bot. [Bot Telegram](https://core.telegram.org/bots)

```sh
curl --fail-with-body -H "$auth" --json '{"id":"bot-team","type":"telegram","token":"$TELEGRAM_TOKEN"}' "$base/v1/channels"
curl --fail-with-body -H "$auth" --json '{"id":"gruppo-supporto","name":"Team supporto","channel_id":"bot-team","chat_id":"-1001234567890"}' "$base/v1/destinations"
```

`GET /v1/channels` e `GET /v1/destinations` elencano le voci con `limit` e `offset`. `PATCH /v1/channels/{id}` aggiorna nome, abilitazione o token. `PATCH /v1/destinations/{id}` aggiorna nome o abilitazione. Per assegnare una chat diversa crea una nuova destinazione. Il runner verifica le voci di catalogo alla pubblicazione e ricontrolla l’abilitazione della destinazione e del bot a ogni invio. Le modifiche al catalogo sono persistenti e si applicano a caldo. Per esempio:

```sh
curl --fail-with-body -X PATCH -H "$auth" --json '{"enabled":false}' "$base/v1/destinations/gruppo-supporto"
```

Durante il run Antigravity riceve il tool MCP `invia_messaggio(destinazione, testo)`, con gli ID autorizzati per quella versione. Nel prompt della missione puoi scrivere «Manda una sintesi a personale». Il runner inoltra testo semplice (fino a 4096 caratteri) con `sendMessage`. Se Telegram non conferma l’invio, il tool segnala l’esito incerto. Il runner effettua un solo tentativo per chiamata. L’autorizzazione MCP è temporanea e limitata al run. [Telegram Bot API](https://core.telegram.org/bots/api#sendmessage) · [MCP in Antigravity](https://antigravity.google/docs/mcp)

Per verificare entrambi i percorsi con Antigravity autenticato, dopo la build esegui `node test/live-telegram.mjs <modello-flash>`. Il test usa un run del modello e registra le due consegne in memoria.

### Calendario

Il manifest richiede `"format_version": "1.0"`. Se il campo manca o ha un valore diverso, il runner rifiuta la pubblicazione con HTTP 422. `GET /v1/info` dichiara `protocolVersion: "1.0"`, `capabilities.startModes` e `capabilities.workspaceModes`.

Al riavvio, il runner sospende le missioni già installate con un formato non supportato. I risultati precedenti restano disponibili secondo le normali regole di ritiro. Per riprendere le esecuzioni, pubblicare un pacchetto v1 con un numero di versione della missione superiore.

| Modalità | Valore di `schedule` | Comportamento |
| --- | --- | --- |
| Manuale | `null` o campo omesso | La missione può restare installata per sempre o essere avviata via API. |
| Cron | `{"cron":"0 9 * * *","timezone":"Europe/Rome"}` | Avvio ricorrente nel fuso della missione. |
| A data | `{"at":"2026-12-01T09:00:00+01:00"}` | Un avvio all’istante indicato. Le scadenze già trascorse alla pubblicazione o perse durante il fermo vengono registrate e consumate. |
| Immediata | `{"immediate":true}` | Una versione abilitata viene installata e riceve un unico `run_id` nella stessa transazione. Il retry dello ZIP restituisce la stessa ricevuta. A capacità esaurita o per missione già occupata la pubblicazione restituisce 409 ed è ritentabile. |

L’avvio manuale è disponibile per tutte le modalità su una missione abilitata. Per avviare immediatamente una nuova versione si usa la pubblicazione. Un `PATCH` può abilitare o sospendere la missione oppure impostare un calendario manuale, cron o a data.

Il campo `workspace` ammette `temporary` (default) e `persistent`. Ogni run parte con `package/` ricostruita dallo ZIP, `tmp/` e `output/` ripulite e senza il `result.json` del run precedente. L’adattatore aggiorna il suo file agente e comunica queste convenzioni nel prompt. In modalità persistente il resto del progetto, ad esempio `scripts/sync.py` e `data/jira.sqlite`, rimane disponibile per la stessa missione dopo riavvio o ripubblicazione. I progetti sono separati per identificativo sotto `/data/missions/<sha256 del mission_id>/`. La rimozione della missione lascia i file del progetto sul volume. Un run temporaneo usa una cartella separata che viene rimossa alla conclusione.

`GET /v1/health` riporta ad esempio `{"status":"degraded","harness":{"type":"antigravity","status":"login_required"}}`. Lo stato dell’harness distingue `ready`, `login_required` (segnale esplicito della CLI), `unavailable` (problema operativo) e `unknown` (diagnosi inconclusiva). Il token LRP continua a proteggere l’endpoint. Il ritiro di risultati già pronti funziona anche durante un problema dell’harness.

### Trigger API

Il trigger si abilita su una missione già pubblicata ed è indipendente da `schedule`. Il runner annuncia `api_trigger` in `capabilities.startModes`. Con il token dell’istanza, `POST /v1/missions/{id}/trigger-token` genera una credenziale per quella sola missione e restituisce `{"token":"…"}`. Una nuova emissione sostituisce la credenziale precedente. `DELETE` sullo stesso percorso la revoca. La rotazione e la revoca conservano gli eventi già accettati.

Il sistema esterno invia un oggetto JSON di massimo 1 MiB, con un `event_id` stabile per missione e un `payload` JSON facoltativo. Nell’esempio `base` è l’URL del runner e `TRIGGER_TOKEN` è la credenziale della missione.

```sh
curl --fail-with-body -H "Authorization: Bearer $TRIGGER_TOKEN" \
  --json '{"event_id":"ticket-4821-aperto","payload":{"ticket_id":"HIS-4821"}}' \
  "$base/v1/missions/triage/trigger"

curl --fail-with-body -H "Authorization: Bearer $TRIGGER_TOKEN" \
  --json '{"event_id":"sync-2026-11-27"}' "$base/v1/missions/triage/trigger"
```

Il runner salva evento, versione del pacchetto e run in una transazione SQLite, poi risponde HTTP 202 con `event_id` e `run_id`. Un retry con lo stesso evento restituisce lo stesso run anche dopo un riavvio o l’ACK. Cambiare i dati mantenendo lo stesso ID restituisce 409 `event_conflict`. L’ordine dei campi di un oggetto è irrilevante. Un payload omesso è distinto da `null`.

Ogni evento ha un run proprio. Quando la missione o il runner sono occupati, il run resta `queued`. Il runner avvia il primo evento eseguibile in ordine di ricezione, rispettando la capacità globale e un solo run attivo per missione. Il pacchetto è quello in vigore all’accettazione. I riferimenti alle variabili vengono risolti all’avvio effettivo. L’harness trova l’evento in `tmp/event.json`, con lo stesso formato della richiesta. La cronologia e la Outbox riportano `origin: "api_trigger"`, `event_id` e `accepted_at`. Durante l’attesa `started_at` è `null`. Con il token dell’istanza si consulta `GET /v1/runs/{run_id}`. I risultati conclusi seguono il normale ciclo Outbox e ACK.

La sospensione della missione rifiuta i nuovi eventi con 409 `suspended` e mette in pausa quelli in attesa fino alla riabilitazione. La rimozione revoca il token e conclude come `interrupted` i run ancora in coda. Dopo un riavvio ripartono i run in coda delle missioni abilitate. Quelli che erano già in esecuzione seguono la normale regola di interruzione.

## Comportamento del runner

| Operazione | Comportamento della prima implementazione |
| --- | --- |
| Pubblicazione | `POST /v1/missions` installa la prima versione. `PUT /v1/missions/{id}` installa una versione successiva. La stessa versione con gli stessi byte conferma l’installazione, con byte diversi restituisce 409. |
| Calendario | Cron a cinque campi e fuso IANA. Il runner salta le scadenze perse durante un fermo e quelle che coincidono con un run già attivo. `last_skipped` riporta il motivo più recente. Il cambio dell’ora segue Croner nel fuso della missione. |
| Capacità | `MAX_CONCURRENT_RUNS` vale 1 di default. A capacità esaurita un avvio manuale riceve 409 e una scadenza viene saltata. Una missione ha al massimo un run attivo anche tra versioni diverse. |
| Avvio | `POST /v1/missions/{id}/run` usa un `request_id` generato dal client. `GET /v1/missions/{id}/requests/{request_id}` recupera l’esito di una richiesta già accettata. Un client offline può verificare l’esito alla riconnessione senza accodare un nuovo comando. |
| Modifiche operative | `PATCH` modifica abilitazione o calendario. Una nuova versione applica i valori del suo manifest. Una missione sospesa rifiuta nuovi avvii. `DELETE` rimuove la missione dalla pianificazione e lascia terminare il run in corso. |
| Ripartenza | Un run ancora attivo al riavvio del runner diventa `interrupted` e compare in Outbox. L’associazione tra richiesta manuale e run sopravvive al riavvio. |
| Consegna | `GET /v1/outbox` restituisce i risultati in attesa. Tutti i client autorizzati vedono la stessa Outbox. L’ACK è idempotente e libera i byte degli allegati per tutti i client. Il risultato resta in cronologia. |
| Liste e limiti | Le liste rispondono con `items` e accettano `limit` (1–100) e `offset`. Limiti per missione: ZIP 16 MiB, contenuto espanso 32 MiB. Limiti per run: 128 allegati per complessivi 8 MiB e 1 MiB per `result.json`. |

## Adattatore Antigravity

`GET /v1/parameters` espone in `parameters.model.options` tutti gli identificativi restituiti da `agy models`, nello stesso ordine. Il primo è il default proposto al client. Per limitare i modelli che una missione può scegliere, impostare ad esempio `AGY_MODELS=gemini-3.8-flash-low,claude-sonnet-4-6` nell’ambiente del runner. Una variabile assente o vuota abilita l’intero catalogo. Se il filtro non corrisponde ad alcun modello dell’account, l’endpoint restituisce HTTP 503 con `models_unavailable`. Il client specifica `model` nella missione e può impostare `timeout_seconds` da 1 a 3600 (default 600).

`GET /v1/usage/limits` legge le quote dell’account autenticato tramite il comando incorporato `agy --print /usage --output-format json`. Ogni elemento di `limits` rappresenta un gruppo di modelli che condivide le stesse finestre. `group` è il nome fornito dalla CLI. `scope_id` identifica il gruppo su quel runner. Due runner collegati allo stesso abbonamento possono consumare la stessa quota. Il filtro `AGY_MODELS` riguarda la scelta dei modelli da eseguire e lascia visibili tutti i gruppi di quota.

Ogni finestra riporta l’`id` del provider e, se disponibili, `duration_minutes`, `remaining_percent` (da 0 a 100) e `resets_at`. Le letture sono riutilizzate per un massimo di 60 secondi e `observed_at` conserva l’istante dell’osservazione. Se la CLI fallisce o restituisce dati illeggibili, l’endpoint risponde HTTP 503 con `limits_unavailable` e ritenta alla richiesta successiva.

L’operatore sceglie l’isolamento dell’intera istanza con `AGY_SANDBOX_MODE`. La modalità effettiva è visibile in `GET /v1/info` nel campo `harness.sandbox`. I campi del manifest e le variabili gestite via API non possono cambiarla.

| Valore | Comportamento |
| --- | --- |
| `container` | Predefinito nell’immagine Antigravity e in Compose. Il confine di isolamento è il container. La CLI avvia senza conferme gli script con `python3`, `node`, `sh` o `bash`, seguiti dal percorso `package/…` o `scripts/…` relativo alla radice del workspace. |
| `antigravity` | Predefinito per l’eseguibile avviato fuori dall’immagine. La CLI usa la propria sandbox per il terminale. In Linux questa modalità richiede un runtime che supporti i namespace utente non privilegiati. |

Nella modalità Docker, un cron può avviare ad esempio `python3 package/sync_jira.py` con l’utente `node`. Lo script riceve le variabili della missione e raggiunge Jira attraverso la rete del container. Il profilo Docker ordinario è sufficiente. Assegnare un volume e un’istanza distinti a gruppi con livelli di fiducia diversi: gli script condividono l’utente Linux del runner e possono accedere a quanto quell’utente può leggere o scrivere, incluso `/data`. Le regole della CLI approvano invocazioni di script per percorso; chi può ripubblicare uno script può modificarne il comportamento.

Per cambiare modalità impostare `AGY_SANDBOX_MODE=antigravity` (o `container`) nel file di ambiente Compose e ricreare il servizio con `docker compose up -d`. Le missioni già pubblicate acquisiscono la nuova modalità dal run successivo. [Permessi della CLI](https://antigravity.google/docs/cli-permissions)

Per verificare un’istanza Compose di prova già autenticata, compilare il progetto e dalla sua cartella eseguire `node --env-file=.env test/compose-cron.mjs http://127.0.0.1:4100`, adattando la porta. Il test usa un modello disponibile e richiede `LRP_SECRETS_KEY` sul runner. Pubblica una missione con cron e un valore sintetico, verifica l’hash prodotto da Python al primo minuto utile, poi conferma il ritiro e rimuove missione e variabile.

La risposta finale dell’harness alimenta `text`. I file in `output/` diventano allegati e `result.json` alla radice del run alimenta `data`. Il runner registra i contatori di consumo che la CLI comunica per quel run. L’adattatore dichiara `runUsage: true` per questi contatori e `accountLimits: true` per le quote dell’abbonamento.

## Sviluppo e test

Per provare una modifica al runner, ripeti la [build locale di Antigravity](#build-locale-di-antigravity). Dalla radice del repository puoi eseguire la suite di test con npm.

```sh
npm ci
npm test
```

I test automatici usano l’API LRP, un processo CLI locale simulato e database temporanei. Per provare esplicitamente l’intero ciclo con un account Google già autenticato sulla macchina, eseguire `npm run build` e poi `node test/live-smoke.mjs ID_MODELLO_FLASH`. Questa prova usa una missione sintetica, verifica il contenuto dell’allegato fino all’ACK e consuma un run dell’account.
