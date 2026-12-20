# Load Mission Console

Console web per preparare missioni, pubblicare pacchetti LRP e ritirare gli output. UI e server MCP condividono il backend Node.js 26, TypeScript e Fastify. Il runner conserva calendario, eventi in coda e run accettati anche a console spenta. [Specifica del client su LogsMe](http://localhost:5178/notes/510jjvk7)

## Avvio locale con Docker

Dalla cartella `load-mission-console`:

```sh
docker compose up -d --build
docker compose exec console cat /data/setup-code
```

Apri [la console locale](http://localhost:4280), inserisci il codice monouso e scegli nome e password del primo amministratore. La password richiede almeno 12 caratteri. In **Settings → Users** puoi creare altri account. Ogni utente ha una raccolta privata. Ogni istanza LRP si collega a un solo account, perché il suo bearer dà accesso a tutte le missioni e a tutta la sua Outbox.

Per collegare un runner servono il suo URL raggiungibile dal container e il bearer LRP di gestione. Su Docker Desktop per Mac un runner sul computer host è raggiungibile attraverso `http://host.docker.internal:PORTA`. In una rete Docker condivisa si può usare il nome del servizio. Un amministratore può abilitare le origini raggiungibili dagli altri utenti in **Settings → Allowed runner origins**.

### Accesso diretto sul computer locale

Su un computer personale con un solo account amministratore e nessun altro utente nella console, imposta `LOCAL_NO_LOGIN=1` in `load-mission-console/.env` e rilancia `docker compose up -d --build` da questa cartella. La console usa l'account esistente senza chiedere una password. Chiunque raggiunga il servizio ha i permessi di quell'account. Mantieni la porta su `127.0.0.1` e la rete Docker dedicata, senza proxy o tunnel. MCP e i runner continuano a richiedere i rispettivi token.

Per ripristinare il login o aggiungere utenti, imposta `LOCAL_NO_LOGIN=0` e rilancia `docker compose up -d`. La password originale resta valida.

### Account dell’abbonamento del runner

In **Runners → Details** le quote vengono richieste al runner all’apertura. L’email e il piano indicano l’ultima verifica salvata in locale, con la relativa data. L’API LRP non comunica questi due dati. Dopo un cambio di account verifica di nuovo l’identità sul runner e aggiorna la registrazione. La console non ha bisogno di accesso SSH.

Per importare una verifica usa `docker compose exec -T console node dist/load-mission-console/src/record-account.js < verifica.json`. Conserva il file fuori dal repository. Includi soltanto i campi dell’esempio, con l’URL registrato, l’identificativo remoto e l’ora effettiva del controllo. Il piano è facoltativo.

```json
{
  "remote_id": "example",
  "url": "https://runner.example.org",
  "email": "operator@example.org",
  "plan": "Example plan",
  "verified_at": "2025-01-01T10:00:00Z"
}
```

Il database del volume `console-data` conserva la verifica più recente in `runner_accounts`. La console mostra i dati solo al proprietario del runner e solo finché corrisponde l’URL. I tool MCP non includono questa registrazione.

## Preparare e pubblicare

1. Crea una bozza con titolo e descrizione. Aggiungi i file della missione e dell’agente nella scheda **Files**. In **Settings** scegli modello, modalità, workspace e percorsi di skill e asset.
2. **Validate** controlla riferimenti, inventario e limiti LRP. Scegliendo un runner controlla anche modalità, workspace e parametri dichiarati.
3. **Publish** archivia uno ZIP immutabile e invia la versione al runner scelto. Una pubblicazione immediata può avviare un run. Nella scheda **Versions** puoi confrontare una versione archiviata con la bozza, scaricare lo ZIP o inviarlo a una seconda destinazione.
4. Dalla scheda **Installations** puoi avviare, sospendere o abilitare la missione. Per accettare chiamate esterne, genera un token trigger e consegna al chiamante l’URL e il token mostrati una volta. Il runner accetta un oggetto JSON con `event_id` e `payload` facoltativo.
5. In **Runs**, **Collect result** verifica gli allegati, salva testo, dati e byte e infine conferma il ritiro al runner. Un errore di connessione durante un invio o un ACK può essere ritentato dalla stessa operazione.

Il titolo entra nel manifest LRP v1. La descrizione è versionata nella console e compare nella bacheca. Le esportazioni ZIP conservano il formato LRP v1 del runner. Quando importi un pacchetto puoi aggiungere una descrizione locale.

## Accesso MCP

In **Settings → MCP tokens** crea un token nominativo. Il permesso **Read only** espone monitoraggio, file e output già raccolti. **Read and write** aggiunge preparazione, pubblicazione, avvio, sospensione e ritiro. Ogni token può essere revocato individualmente.

Configura il client MCP per **Streamable HTTP** all’endpoint [MCP locale](http://localhost:4280/mcp) e invia il token mediante l’header `Authorization: Bearer <token>`. Il backend autentica ogni richiesta. I tool di modifica ricevono `mission_id` e la revisione attesa della bozza. Per un retry di avvio riusa lo stesso `request_id`. Per un retry di pubblicazione usa lo stesso runner e la versione archiviata. Se un altro client ha già installato una versione incompatibile, la sezione ricevute offre una conferma esplicita per superarla. Da MCP passa la revisione e la versione osservata in `after_version`.

| Operazione | Tool MCP |
| --- | --- |
| Consultare runner e missioni | `list_runners`, `get_runner`, `list_missions`, `get_mission` |
| Preparare la bozza | `create_mission`, `update_mission`, `list_mission_files`, `read_mission_file`, `put_mission_file`, `delete_mission_file` |
| Validare e inviare | `validate_mission`, `publish_mission`, `start_mission`, `set_mission_enabled` |
| Consultare e ritirare i risultati | `list_runs`, `get_run`, `collect_run_result`, `read_run_attachment` |

`put_mission_file` riceve l’intero contenuto in UTF-8 o base64. La risposta restituisce la revisione da usare per la scrittura successiva. `get_mission` accetta `runner_id` per scegliere un’installazione e `compare_version` per confrontare la bozza con uno ZIP archiviato.

## Persistenza e configurazione

Il volume Compose `console-data` è montato in `/data`. Il database SQLite conserva account, sessioni, impronte dei token MCP, registrazioni dei runner, indice delle bozze, versioni, tentativi di invio e risultati. Le cartelle degli utenti contengono bozze, ZIP e allegati. Il bearer di ogni runner è cifrato con la chiave `storage.key` del volume. Il backup completo comprende tutto il volume, inclusa la chiave. Per una copia a console ferma usa `docker compose stop` e riavvia con `docker compose start`.

La configurazione predefinita espone il servizio solo sul loopback del computer. Per usare un’altra porta imposta `CONSOLE_PORT` e il corrispondente `PUBLIC_ORIGIN`. Per servire il client dietro un reverse proxy HTTPS configura l’origine pubblica esatta e preserva l’header `Host`. Con un’origine HTTPS i cookie di sessione usano il flag `Secure`.

## Test locali

Dalla radice del repository, con Node.js 26 e npm:

```sh
npm ci
npm run build
npm ci --prefix load-mission-console
npm test --prefix load-mission-console
```

Le prove avviano istanze LRP su loopback, un harness di test e un client MCP SDK. Verificano autenticazione e revoca, conflitti di revisione, ZIP immutabili, installazioni multiple, riavvii, perdita di risposte e integrità degli allegati. Usano directory temporanee e funzionano senza un account AI.
