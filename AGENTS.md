# LM Runner

Il [runner](README.md) riceve pacchetti ZIP via HTTP, pianifica le missioni e conserva i risultati fino alla conferma di ritiro (ACK). La [Console](load-mission-console/README.md) e il [client Python](skills/loadmission-runner-client/SKILL.md) usano il protocollo LRP v1. La skill del client descrive l’uso del prodotto. Qui trovi le regole di sviluppo.

La base è `main`. I workflow versionati non reagiscono ai push sui rami. [Test Codex adapter](.github/workflows/test-codex.yml) parte su pull request o avvio manuale. Per il lavoro del maintainer usa l’avvio manuale autorizzato sul ramo, verifica lo SHA della run e controlla che la CLI sia stata provata nell’immagine. Integra i controlli mancanti per area. Per modifiche solo documentali verifica contenuti e rimandi.

## Flusso Git per gli agenti del maintainer

1. Prima di scrivere dichiara in chat repository e scopo. Se ne emerge un altro, annuncialo prima di modificarlo. Se esci dall’incarico chiedi conferma per l’estensione. Leggi anche le istruzioni dell’area. In sola lettura evita operazioni con effetti.
2. In sviluppo aggiorna i riferimenti remoti. Verifica base, stato, diff e staging, commit da ricevere o inviare, rami, worktree e stash. Preserva il lavoro preesistente anche negli stessi file. Se non è separabile, chiarisci prima di toccarlo. Niente scarti, riscritture o cherry-pick senza decisione esplicita del maintainer.
3. Riprendi il ramo dell’attività nella sua copia. Per un nuovo sviluppo aggiorna la linea di riferimento solo in fast-forward e crea il feature branch prima delle modifiche. Segnala divergenze o commit inattesi. Preferisci un solo ramo attivo. Se un altro lavoro è aperto, concorda prima la chiusura, la sospensione o il parallelismo. In parallelo separa rami e worktree, assegna un solo autore per file condiviso e integra un ramo alla volta.
4. Appena un’unità logica è verificabile, controlla diff, staging e prove rapide. Proponi tu il commit delle sole modifiche pertinenti e attendi conferma. Prima di iniziare altro nello stesso repository, anche sullo stesso ramo, esegui il commit confermato oppure concorda con il maintainer sospensione e isolamento. Una nuova richiesta non vale come OK.
5. A ogni conclusione, cambio di attività o pausa, riferisci per repository ramo, modifiche tue e preesistenti, commit, push, merge, prove e residui. Proponi il passo successivo fino alla chiusura. Ogni OK vale solo per i repository e le operazioni indicate. Dopo il solo commit proponi il push, con destinazione ed effetti.
6. Presenta risultato, diff, SHA, destinazione, prove e limiti. Verifica la CI sullo SHA proposto o concorda una deroga specifica con prove equivalenti prima e dopo. Proponi il merge diretto senza PR e attendi l’OK. Se la base avanza ripeti i controlli pertinenti. Se cambia il risultato, chiedi un nuovo OK. Rispetta le protezioni e segnala eventuali conflitti.
7. Esplicita push e pulizia nella proposta. Dopo ogni push autorizzato verifica lo SHA remoto. Dopo il push della linea integrata verifica anche la CI o le prove concordate e riallinea la copia principale se libera e sicura. Rimuovi solo dopo conferma i rami dell’attività interamente integrati e inutilizzati e i worktree aggiuntivi senza lavoro da conservare.
8. Il merge non autorizza il rilascio. Per tag di deploy `v...`, pubblicazione, deploy e rollback serve conferma specifica del maintainer per versione, destinazione e operazione. Parti dalla linea integrata e collaudata. Mai da un feature branch salvo deroga esplicita per quel ramo e rilascio, nel rispetto dei vincoli del progetto.

## Registri e collaborazione

- [ADR-GAPS.md](ADR-GAPS.md) è facoltativo durante lo sviluppo. Se risolvi una voce nota, aggiornala nella stessa modifica dopo la verifica. Mantieni i residui. [ADR-CRITICAL-TASKS.md](ADR-CRITICAL-TASKS.md) raccoglie proposte. Il maintainer decide quali affidare. Nessuna autorizza interventi da sola.
- Per gli incarichi gestiti via LogsMe usa MCP entro il mandato. Per contribuire dall’esterno bastano i file versionati. Se il maintainer si rivolge a un agente per nome usa `load_agent`. Chiedi solo se il nome è ambiguo. Per un task specifico usa `load_mission` con `task_id` e, solo se hai già un agente selezionato, `include_agent: false`. Incarichi e snapshot non cambiano il ruolo scelto. Non serve un task per lavorare.
- Applica le istruzioni dell’agente e le regole esplicitamente incorporate, rispettando istruzioni superiori e permessi reali. Carica solo le risorse pertinenti. Per le skill leggi la nota o l’allegato `SKILL.md` con `read_attachment`, controllando versione e impronta. Se manca una fonte, segnalalo senza inventarne il contenuto. Sospendi solo il passaggio dipendente. Per i task assegnati verifica lo stato, riprendi il lavoro in corso e consegna risultato, prove e limiti. Nessuna comunicazione esterna senza mandato.

## Prima prova locale dalla radice

Con Node.js 26 e Git, in una shell senza configurazioni Git personali né variabili che puntano a un altro indice o repository, esegui

```sh
node --test test/runner-images.test.mjs
```

Attesi tre casi superati sulla selezione delle immagini, nessuno saltato. Il terzo crea e rimuove un repository temporaneo con commit sintetici. Non occorrono dipendenze npm, rete, Docker o credenziali.

Per il codice usa una copia dedicata, npm, Git, `zip`, Python 3.9+, shell Unix, directory temporanee eseguibili e porte locali libere. Dopo aver verificato il [lockfile](package-lock.json), gli script e l’accesso al registro, esegui `npm ci --no-audit --no-fund` e `npm run build`. L’installazione sostituisce le dipendenze e la build genera `dist/`.

Per provare il servizio senza account, dopo la build usa `npm start` in un ambiente isolato con `HOST=127.0.0.1`, porta `PORT` libera, `DATA_DIR` temporanea vuota, `RUNNER_ID=fixture`, `LRP_TOKEN` sintetico privato e `AGY_BIN="$PWD/test/fixture-agy.mjs"`. Con il bearer di prova, `GET /v1/health` deve restituire HTTP 200, `idle` e `harness.status=ready`. La simulazione serve per la disponibilità locale. Per la consegna usa le prove sottostanti. Anche dopo errori arresta solo i processi avviati e ripulisci solo i dati della prova.

## Verifiche per area

Riproduci il difetto, conserva il caso di regressione e aggiorna le guide interessate. Prima del commit rileggi il diff ed esegui `git diff --cached --check`. Per il codice verifica anche i tipi con `npm run build` ed esegui unitari e integrazioni rapide del modulo. Dopo la build usa `node --test` seguito dai file pertinenti. `npm test` ricompila ed esegue `test/*.test.mjs`.

- **Runner e dati** · Per [contratto](src/contract.ts), [API](src/server.ts) e [SQLite](src/store.ts) usa `test/runner.test.mjs`, `test/lifecycle.test.mjs` e `test/trigger.test.mjs`. Verifica rifiuti senza effetti, riavvio e un solo run al retry. In `test/environment.test.mjs` e `test/telegram.test.mjs` verifica riservatezza, autorizzazioni e revoca senza invii reali.
- **Adattatori** · Usa `test/codex.test.mjs`, `test/pi.test.mjs` e `test/copilot.test.mjs` per autenticazione, interruzioni e risultati. Antigravity è simulato nei test del runner. In `test/pi.test.mjs` due casi richiedono `LRP_TEST_PI_BIN` con il percorso assoluto della CLI indicata dal [Dockerfile](Dockerfile) e un provider simulato su loopback. Segui anche la [guida Codex](docs/codex.md).
- **Client e Console** · Dopo la build del runner esegui separatamente `node --test test/loadmission-runner-client.mjs`. Per la Console dalla radice esegui `npm ci --prefix load-mission-console` e `npm test --prefix load-mission-console` come da [guida](load-mission-console/README.md). Verifica permessi, isolamento utenti, ZIP immutabile, salvataggio prima dell’ACK e ripresa dopo risposta persa. Per modifiche al contratto prova tutti i consumatori e le combinazioni di versioni supportate. Per avviare la Console consulta la stessa guida, usa dati dedicati, login attivo e verifica HTTP 200 su `/health` prima del flusso utente.
- **E2E** · Playwright per browser, API e CLI resta da introdurre. Quando intervieni su questi percorsi verifica dal punto di ingresso fino alla rilettura di risultato e allegati. Per le missioni di esempio segui le [verifiche locali](examples/loadmission-security/README.md) senza pubblicarle.

Se l’impatto è incerto esegui la regressione completa. Riporta primo errore, casi saltati, instabili, assenti o vuoti. Sospendi il passaggio dipendente se manca una prova determinante.

## I tag pubblicano pacchetti su GHCR

- Prima del tag verifica integrazione in `main`, regressione sullo stesso SHA e configurazione, provenienza, permessi, licenze e versioni delle dipendenze. I [tag pubblici](.github/workflows/publish-runner-images.yml) `vMAJOR.MINOR.PATCH` selezionano Codex, Pi e Copilot interessati dall’ultima pubblicazione riuscita. Il [tag privato](.github/workflows/publish-private-antigravity.yml) `antigravity-vMAJOR.MINOR.PATCH` pubblica solo Antigravity e richiede una verifica separata della regressione. Entrambi richiedono approvazione specifica prima di creare o inviare il tag.
- Segui [Publishing images to GHCR](README.md#publishing-images-to-ghcr). Confronta SHA, revisione OCI, digest, licenze, esito CLI per amd64 e arm64 e accesso atteso. Verifica anche il rifiuto anonimo per l’immagine privata. Prima di ritentare controlla le pubblicazioni parziali. Se un riferimento di versione o SHA rischia di cambiare digest, fermati. Il tag mobile e `/v1/info` da soli non identificano la build.
- I workflow consegnano immagini. Un’installazione gestita richiede un mandato distinto, un percorso di deploy tramite tag, una ricevuta, verifica del digest attivo, disponibilità e prova funzionale autorizzata. Se il percorso manca, sospendi il deploy. Nessuna installazione manuale via SSH.

## Proteggi dati e account

Usa solo dati sintetici e servizi simulati nelle prove ordinarie. Login, test `live-*`, `compose-cron.mjs`, missioni, invii, accesso a servizi reali e consumo di quote richiedono autorizzazione per account ed effetti. Il token di gestione vale per l’intera istanza. Separa istanze, profili e volumi per gruppo di fiducia. Non esporre chiavi o contenuti privati in log, pacchetti o rapporti. L’ACK libera gli allegati per tutti i client.

Prima di rischiare dati verifica mandato, copia coerente protetta e ripristino isolato con invii e pianificazioni inibiti. Conserva `LRP_SECRETS_KEY` separatamente dal volume runner. Per la Console includi `storage.key` nella copia protetta del volume. Prova riavvio, permessi, allegati e variabili sintetiche. Prima di tornare indietro verifica compatibilità e preserva le scritture successive.
