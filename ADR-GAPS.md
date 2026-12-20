# LM Runner · Lacune aperte

[Guida operativa](AGENTS.md) · [Proposte critiche](ADR-CRITICAL-TASKS.md)

Linea `main` · Riscontri sul codice di `d3896f8` al 20 dicembre 2026. La consultazione è facoltativa. Mantieni qui solo i residui dopo una correzione verificata. P0 indica un rischio da affrontare prima dell’operazione interessata, P1 una priorità alta. Le voci G riguardano requisiti obbligatori (MUST).

## Scostamenti dimostrati

<a id="g01"></a>

### G01 · P0 · ADR-010 · Conservare i riferimenti pubblici già distribuiti

Il [workflow pubblico](.github/workflows/publish-runner-images.yml) alle righe 79–89 limita il retry all’ultima esecuzione e al tag originale. Alle righe 100–111 e 144–157 può ricostruire l’immagine e riassegnare sia il riferimento di versione sia quello per commit. Il controllo del digest avviene dopo l’assegnazione. Il [percorso privato](.github/workflows/publish-private-antigravity.yml) verifica e riusa invece il digest già associato alla versione.

**Impatto** — Se una pubblicazione si interrompe dopo la scrittura dei tag, un nuovo tentativo con contenuto diverso può cambiare ciò che scarica chi ha fissato la versione. Nessuna sovrascrittura effettiva accertata. **Chiusura** — Simulare il retry su un registro di prova. Preservare i riferimenti versione e SHA esistenti, accettare lo stesso digest e sospendere la promozione in caso di conflitto o lettura incerta. Distinguere il tag mobile del runner.

### G02 · P1 · ADR-001 e ADR-005 · Controllare i push dei rami

[Test Codex adapter](.github/workflows/test-codex.yml) parte solo su pull request o avvio manuale. Gli altri due workflow reagiscono ai tag. Un push di sviluppo e quello su `main` possono quindi restare senza riscontro automatico.

**Chiusura** — Su entrambi i tipi di ramo osservare GitHub Actions sullo SHA inviato, senza pubblicazioni. Verificare contenuti per modifiche solo documentali, build e prove pertinenti per il codice. Conservare il controllo della CLI Codex nell’immagine.

### G03 · P1 · ADR-001 e ADR-011 · Provare i consumatori del contratto LRP

Il [comando di radice](package.json) seleziona `test/*.test.mjs`. Esclude [il client Python](test/loadmission-runner-client.mjs) e [i test della Console](load-mission-console/test/console.test.mjs). I workflow non li richiamano separatamente. Anche i due test Pi con CLI reale vengono saltati senza `LRP_TEST_PI_BIN` in [test/pi.test.mjs](test/pi.test.mjs). Solo la release pubblica prepara la CLI Pi.

**Impatto** — Un cambio a ZIP, permessi, conferma di ritiro (ACK) o parametri del modello può passare i controlli del servizio e rompere un consumatore. **Chiusura** — Per ogni componente interessato eseguire in CI i comandi separati di [AGENTS.md](AGENTS.md) e verificare i casi effettivi. Per Pi usare la versione del Dockerfile e il provider simulato. Una modifica incompatibile al contratto deve far fallire la prova interessata.

### G04 · P1 · ADR-001 · Esercitare il percorso pubblico con Playwright

Nei due manifest npm e nell’albero versionato manca la suite Playwright. [Il recupero della Console](load-mission-console/test/recovery.test.mjs) prova riavvii, allegato corrotto e ACK perso con servizi reali locali e un esecutore simulato. La prova Node del client copre la CLI. Resta scoperto il percorso browser e manca la verifica E2E comune di API e CLI.

**Chiusura** — Con Playwright e dati sintetici creare e riaprire una bozza dalla UI, pubblicarla sul runner locale, recuperare l’allegato integro e rileggerlo dopo il riavvio. Dalla API e dalla CLI verificare anche il rifiuto senza permesso e il retry dopo una risposta persa, con un solo run e nessun ACK prima del salvataggio. Conservare le prove native.

### G05 · P1 · ADR-001 · Verificare il runner prima della pubblicazione privata

[Il workflow Antigravity](.github/workflows/publish-private-antigravity.yml) controlla accesso, piattaforme, revisione, versione di `agy` e riferimenti GHCR. Non esegue né acquisisce l’esito della regressione LRP sullo stesso candidato. La CLI può avviarsi anche con una regressione nella consegna dei risultati.

**Chiusura** — Prima della pubblicazione privata richiedere un esito riuscito per i casi pertinenti al runner e all’adattatore sullo stesso SHA e configurazione. Con registro simulato dimostrare zero pubblicazioni per esito assente, fallito, vuoto, incompleto o di un altro SHA. Mantenere i controlli attuali su entrambe le architetture.

## Verifiche in sospeso · MUST quando applicabili

| ID | Quando | Prova da acquisire |
|---|---|---|
| V01 · ADR-000, 005, 012 | Integrazione | Conferme, protezioni e risultati Actions sugli SHA proposto e integrato. In assenza di CI completa serve l’eventuale deroga circoscritta con prove equivalenti prima e dopo. |
| V02 · ADR-002, 008, 010, 014 | Consegna di immagini | Confrontare commit, digest dell’indice e delle piattaforme, revisioni OCI, licenze, accesso previsto e report delle dipendenze. `/v1/info` indica `0.1.0` in [src/server.ts](src/server.ts) anche nei sorgenti dei tag locali `v0.1.2` e `antigravity-v0.1.3`. Usare il digest per distinguere le build. Nessuna verifica del registro o delle installazioni dei destinatari. |
| V03 · ADR-007, 008 | Runtime degradato o variazioni di accesso | [La prova di salute](test/lifecycle.test.mjs) distingue gli stati. Simulare la perdita del login con un risultato già pronto. Seguire per ID nuova richiesta ed esito, ritirare il risultato precedente e verificare che log ed errori non contengano marcatori privati sintetici. |
| V04 · ADR-009 | Cambio formato, ripristino o ritorno a una versione precedente | Ripristinare in isolamento su volumi vuoti con rete, invii e pianificazioni inibiti. Rileggere la variabile cifrata con chiave sintetica separata dal volume runner. Per la Console includere `storage.key`. Verificare dopo riavvio permessi, ZIP, coda, allegati, ACK, ripresa dopo interruzione e conservazione delle scritture successive. |
| V05 · ADR-006, 011 | Cambio di dipendenze o contratto | Partire da una copia pulita, ricostruire runner e Console con i due lockfile. Provare client, Console e runner nelle combinazioni in uso e di transizione, inclusi errore e recupero. |

## Raccomandazioni · SHOULD

- **ADR-001** · Manca un hook pre-commit versionato. Se introdotto, riusare i controlli rapidi senza rete. Isolare le variabili Git prima delle prove che creano repository temporanei. Dimostrare che una regressione viene segnalata senza alterare lo staging.
- **ADR-009** · Dove il fermo ha impatto, confrontare con il gestore durata del recupero e lavoro perso rispetto agli obiettivi concordati.
