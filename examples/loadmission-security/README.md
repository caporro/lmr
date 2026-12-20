# LoadMission · Controllo dell’ultima immagine GHCR

La missione `loadmission-security` v6 su `agy1` parte ogni giorno alle **09:05 Europe/Rome**. Prima scadenza confermata dal runner il 19 dicembre 2026. La stessa esecuzione acquisisce gli input da GitHub e GHCR, esegue i quattro controlli e gestisce l’eventuale avviso Telegram. Il controllo riguarda l’immagine pubblicata su GHCR. La versione installata su wn5 resta fuori ambito.

## GHCR determina il commit da controllare

1. [scan.py](files/scan.py) legge tutte le pagine delle [versioni attive del pacchetto](https://docs.github.com/en/rest/packages/packages#list-package-versions-for-a-package-owned-by-the-authenticated-user). Esclude le voci prive di tag, ordina per `created_at` decrescente e usa l’ID maggiore in caso di parità. Sceglie la prima immagine `linux/arm64` compatibile. Funziona anche se i tag sono solo `sha-<commit>`. Spostare un tag su un vecchio digest non cambia la data di creazione del digest.
2. Verifica gli SHA-256 dell’eventuale indice, del manifest ARM64 e della configurazione. Confronta repository e revisione OCI con il progetto atteso e gli eventuali tag SHA. Se la selezione fallisce, segnala copertura incompleta. Nessun ripiego su un digest configurato, un tag Git o `main`.
3. Ricava la versione da `package.json` del commit OCI e confronta separatamente la SHA di `main`. Legge i due file `package.json` e i due `package-lock.json` della radice e di `test/browser`. Registra l’hash SHA-256 di ciascun file e il numero di file verificati. Esegue `npm audit --package-lock-only --json --ignore-scripts` per produzione, progetto completo e test browser. Nessuna installazione o modifica delle dipendenze.
4. Grype legge `registry:ghcr.io/…@sha256:… --platform linux/arm64 --scope squashed` con il digest del manifest selezionato. Il referto deve confermare piattaforma, manifest, configurazione, revisione e banca dati valida. La scansione dell’immagine può riuscire anche se manca un lockfile.
5. [findings.py](files/findings.py) confronta per ciascun controllo le coppie pacchetto e segnalazione, distinte anche per tipo. Una variazione di gravità, versione installata o disponibilità di una correzione è distinta da una nuova segnalazione. Una scomparsa indica che lo scanner non la rileva più. L’impatto sul servizio richiede una verifica separata.

## Una sola esecuzione gestisce analisi e avvisi

[mission.json](mission.json) è il modello sospeso per le prove locali. Condivide l’orario della v6 pubblicata. Per le pubblicazioni operative mantenere `enabled` a `true`, cron `5 9 * * *`, fuso `Europe/Rome`, workspace persistente e una sola voce in `allowed_destinations`, corrispondente alla chat privata confermata nel catalogo LRP. Conservare il modello del runner e verificare `next_due` dopo la pubblicazione. Token e ID numerico della chat restano nel catalogo del runner, fuori dal pacchetto.

Lo script calcola `notification` alla fine del controllo. Avvisa per segnalazioni nuove o aggravate di livello alto o critico, nuove correzioni per segnalazioni gravi, coppie pacchetto-segnalazione non più rilevate ed esiti incompleti. Il rapporto completo resta disponibile nella console. Le criticità note e invariate da sole non generano messaggi. Se l’ora italiana è precedente alle 09:00 o non è verificabile lo script non genera testo da inviare.

Se `notification.send` è vero, l’agente usa una volta `invia_messaggio` con il solo testo dello script. La valutazione AI rimane nel risultato LRP. Il testo finale indica la conferma o la mancata conferma dell’invio. Il campo `notification` descrive la decisione dello script e non è una ricevuta Telegram. In caso di esito incerto non sono previsti altri tentativi. Per sospendere solo gli avvisi si può disabilitare la destinazione nel catalogo LRP.

Conservare i valori sul runner, fuori dal pacchetto e dal progetto. Lo stesso utente Linux esegue le missioni di agy1. Limitare l’uso a missioni fidate.

| Variabile | Contenuto |
|---|---|
| `LM_AUDIT_TARGET` | Configurazione JSON del servizio, come nell’esempio |
| `LM_AUDIT_CONTENTS` | [Token fine-grained](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens) con Contents e Metadata in lettura sul repository scelto. Rinnovare prima della scadenza |
| `LM_AUDIT_GHCR_USER` e `LM_AUDIT_GHCR_TOKEN` | Account con lettura del pacchetto e PAT classic con [read:packages](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-container-registry) |

```json
{
  "service": "example",
  "repository": "org/example",
  "image": "org/example",
  "organization": true,
  "browser": "test/browser"
}
```

Configurare le quattro variabili prima di premere **Start**. Non servono un checkout del progetto, un processo sul Mac o input temporanei. In `data.evidence` controllare `Origine main`, `File npm verificati` (4/4) e i quattro hash. I file vengono richiesti da [GitHub Contents](https://docs.github.com/en/rest/repos/contents#get-repository-content) con `ref` pari al commit OCI, anche quando `main` è diverso. Il token è separato da quello di GHCR e non viene passato a Grype o npm.

Se una variabile LRP manca, il runner può rifiutare l’avvio prima dell’esecuzione dello script. Se la credenziale è presente ma GitHub nega la lettura, lo script conserva l’ultimo confronto npm valido e tenta comunque Grype. La v6 rifiuta la sezione `manual` nel target. [manual.py](manual.py) era il client della v4 ed è escluso dal pacchetto.

Per un account personale omettere `organization`. Per un altro progetto usare un ID missione distinto e un riferimento LRP separato per il target. Il profilo presuppone un ramo `main`, versioni npm numeriche a tre componenti, lock v2/v3 con pacchetti del registro npm pubblico, nessun workspace multiplo e le etichette OCI di origine e revisione.

Su agy1 la credenziale Contents può essere condivisa fra missioni autorizzate. La selezione del progetto dipende dal target di ciascuna missione. La missione LoadMission legge solo il repository configurato. Una credenziale valida per tutti i repository concede a ogni processo che la riceve l’accesso in lettura anche agli altri. Riservarla a missioni fidate. La rotazione o la revoca interessa tutte le missioni che la usano. Verificare a parte l’accesso alle immagini GHCR per ogni progetto.

Gli audit comunicano a registry.npmjs.org i metadati delle dipendenze del progetto privato. Verificare l’autorizzazione prima di estendere il controllo ad altri progetti. I token non vengono passati a npm. Grype riceve le credenziali tramite un [helper limitato a GHCR](https://oss.anchore.com/docs/guides/private-registries/). La valutazione AI usa il provider di agy1 sui risultati normalizzati.

Servono Linux ARM64, Python 3.11+, npm, CA e spazio eseguibile sul volume. La soglia prudenziale è 5 GiB liberi. Al primo controllo GHCR valido lo script scarica la [versione fissa 0.122.0 di Grype](https://github.com/anchore/grype/releases/tag/v0.122.0). Verifica gli SHA-256 di archivio e binario e ricontrolla il binario a ogni uso. La [banca dati](https://oss.anchore.com/docs/reference/grype/configuration/) si aggiorna automaticamente, con validità massima di 48 ore.

## Il confronto prosegue al cambio di digest

Nel volume persistente `state/` conserva la cache e l’ultimo campione valido per ogni controllo, con blocco esclusivo, checksum e sostituzione atomica. L’identità dello storico comprende servizio, repository, immagine, cartella browser, piattaforma e origine GHCR. Al primo avvio, i campi facoltativi `host` e `known` permettono di importare la misura della v2 solo se include la scansione dell’immagine e corrisponde a commit e digest precedenti. Il vecchio file resta intatto. Un referto mancante o fallito non sostituisce un campione valido.

- Il runner restituisce i risultati degli script in `data`, gli allegati `report.md` e `findings.json` e la valutazione AI separata in `text`. Anche se LRP riporta `succeeded`, controllare `data.coverage` e i quattro esiti. Lo script termina con 0 per copertura completa, 2 per copertura parziale, 3 se interrotto per errore.
- I campi `high` e `critical` contano ID distinti. Dalla v4, `high_pairs` e `critical_pairs` indicano quante coppie pacchetto-segnalazione hanno quella gravità. Per esempio, un unico ID segnalato per due pacchetti conta una volta tra gli ID e due tra le coppie. Per i conteggi fanno fede i risultati degli script.
- Designare un solo client per la raccolta. L’ACK libera gli allegati per tutti. Conservare i risultati raccolti e un backup esterno per mantenere l’intera serie storica oltre la vita del volume.
- Il campo `alerts` conserva anche i rilievi interni che non richiedono un messaggio, come le criticità già note.

## Verifiche locali e rilevamento dei controlli saltati

Dalla radice del progetto con dipendenze LMR già disponibili e skill installata.

```sh
mission=examples/loadmission-security
python3 -B -m unittest discover -s "$mission" -v
npm run build
review=$(mktemp -d)
python3 -B "$mission/preview.py" "$review/preview.zip"
node "$mission/verify.mjs" "$review/preview.zip"
```

La prova usa il client ufficiale offline, un modello di esempio e un agente simulato. Lo ZIP è per revisione. Per una pubblicazione verificare prima il catalogo reale, la versione remota e i quattro file dichiarati in `files/`. [export_runtime.py](export_runtime.py) è uno strumento separato per l’host, escluso dal pacchetto.

[check_runner.py](check_runner.py) richiede l’alias del client LRP associato all’URL HTTPS di agy1. Il registro del client è distinto da quello della console. L’opzione `--preflight` verifica capacità, modello, presenza dei nomi del profilo diretto e disponibilità di una destinazione. Non dimostra i permessi dei token. Il bearer di gestione resta sul client fidato.

Non è installato un secondo cron o un monitor esterno. Se il runner è offline, il processo viene interrotto prima dell’invio o la missione non parte, non può mandare l’avviso. Per una verifica manuale consultare lo storico e `last_skipped` oppure eseguire `check_runner.py` senza opzioni. Lo script usa solo GET e ha una tolleranza di 50 minuti. Verifica stato del runner, salti, prossima esecuzione, copertura, hash dichiarati e avvisi interni. Non invia nulla e non fa ACK. Un avvio manuale nel medesimo minuto può risultare indistinguibile dal cron se manca una registrazione di salto.
