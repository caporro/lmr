# LM Runner · Una proposta critica

Da valutare con il maintainer. Questa proposta non autorizza modifiche, pubblicazioni o nuovi tentativi.

<a id="c01"></a>

## C01 · P0 · Proteggere le versioni pubbliche durante un retry

**Origine** — [G01 · ADR-010](ADR-GAPS.md#g01). Il [workflow pubblico](.github/workflows/publish-runner-images.yml) verifica il tag Git prima del retry e il digest dopo la scrittura su GHCR. Una ricostruzione dello stesso commit può produrre un digest diverso. Chi usa la versione fissata rischia di ricevere contenuti diversi. L’analisi riguarda il comportamento del workflow, senza evidenza di un incidente.

**Intervento minimo** — Prima di riassegnare riferimenti pubblici per versione e SHA, verificarne i digest. Riutilizzare l’immagine verificata quando possibile. Se il contenuto è cambiato, preservare i riferimenti già distribuiti e identificare la nuova build separatamente. Tenere distinto il tag mobile. Conservare i controlli su ultimo rilascio, architetture, licenze e CLI.

**Prova di chiusura** — In un registro isolato simulare un’interruzione dopo la pubblicazione parziale. Ripetere con lo stesso digest e verificare che vengano completati solo i riferimenti mancanti. Con digest diverso o risposta indeterminata verificare che tutti i riferimenti precedenti, incluso quello mobile, rimangano invariati. Provare anche un primo rilascio valido e il rifiuto di un vecchio retry. Per la verifica non servono scritture su GHCR.
