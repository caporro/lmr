# LM Runner · Problemi applicativi del 24 dicembre 2026

## Alta gravità · La Console può inviare l’ACK senza conservare un allegato valido

Una raccolta salva un documento e prova a confermare il ritiro. Il runner risponde con HTTP 500 e conserva i byte. Se nel frattempo il file locale sparisce o si danneggia, dopo il riavvio la Console trova la riga SQLite e invia comunque l’ACK. Il runner può quindi eliminare l’ultima copia integra anche per gli altri client. La Console mostra il ritiro come confermato.

La gravità deriva dalla possibile perdita definitiva di un allegato. La prova richiede un’anomalia locale dello storage. La sua frequenza in esercizio è sconosciuta. Tutti i risultati sono sintetici e riguardano il prodotto alla base `4a54317fee886e81389e580852d31fcd392899d9`. Non sono stati coinvolti utenti o servizi reali.

### Due percorsi portano alla stessa violazione

1. **Ripresa dopo un errore di ACK.** [Fleet.collectResult](../../load-mission-console/src/runners.ts#L548) controlla inventario, lunghezza e hash quando manca il record dei risultati. Con il record già presente e `acked=0`, [il nuovo ACK](../../load-mission-console/src/runners.ts#L587) avviene senza rileggere i file.
2. **Prima raccolta con un file preesistente.** I byte ricevuti sono validi. [writeOnce](../../load-mission-console/src/db.ts#L37) gestisce un percorso già occupato mantenendo il file preesistente. Se il contenuto è sbagliato, [il chiamante](../../load-mission-console/src/runners.ts#L577) prosegue senza verificare il contenuto effettivamente conservato.

### Riproduzione isolata

Dalla radice, con Node.js 26 e le dipendenze di runner e Console installate come nella [baseline](2026-12-24-baseline.md). Eseguire i comandi separatamente. La [prova manuale](../../test/lab/ack-reproduction.mjs) crea uno storage usa e getta per invocazione, usa il database e il codice reali della Console, simula il trasporto in memoria e rimuove solo la propria directory. Il simulatore risponde 404 al download dopo l’ACK. Lo script è fuori dai glob ordinari.

```sh
npm run build
npm run build --prefix load-mission-console
node test/lab/ack-reproduction.mjs control
node test/lab/ack-reproduction.mjs missing
node test/lab/ack-reproduction.mjs corrupt
node test/lab/ack-reproduction.mjs existing
```

| Caso | Preparazione locale | ACK e stato in SQLite | Byte locali uguali all’originale | Esito dell’invariante |
|---|---|---|---|---|
| control | Primo ACK fallito, file integro, riapertura | inviato, 1 | sì | 3/3 superate |
| missing | Stessa sequenza con file rimosso | inviato, 1 | no | 3/3 fallite |
| corrupt | Stessa sequenza con byte diversi a parità di lunghezza | inviato, 1 | no | 3/3 fallite |
| existing | File locale errato già presente alla prima raccolta | inviato, 1 | no | 3/3 fallite |

I tre casi negativi escono con codice 1 per l’asserzione che protegge l’ultima copia. Nessun errore viene assunto come comportamento atteso nella suite di regressione. Il client Python [rilegge gli allegati locali prima dell’ACK](../../skills/loadmission-runner-client/scripts/lrp.py#L319).

### Comportamento atteso e possibile intervento

Prima di qualsiasi ACK, anche al retry, la Console dovrebbe poter rileggere ogni file nella posizione finale e confermarne lunghezza e SHA-256. Se la verifica fallisce, dovrebbe recuperare e verificare di nuovo i byte remoti, salvarli in modo durevole e atomico e solo allora confermare. Se il recupero è impossibile, dovrebbe segnalare l’anomalia, conservare lo stato non confermato ed evitare l’ACK. Va considerato il riuso dello stesso file da parte di più risultati. Un ACK precedente già elaborato dal runner può rendere impossibile il recupero remoto.

Questa campagna lascia il prodotto invariato. Dopo una correzione, integrare nel percorso ordinario la verifica dell’invariante per entrambe le cause e ripetere anche la prova con risposta all’ACK persa.
