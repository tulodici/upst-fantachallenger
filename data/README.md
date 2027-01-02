# Dati settimanali (provider manuale)

Senza API esterna i job `ranking`, `draws` e `results` leggono questi file. Dopo il commit si fa un nuovo deploy
(variabile `DEPLOY_REV`) e si lancia `/import ranking`, `/import draws <lunedì>` o `/import results <lunedì>` dal bot.

- `ranking.json` — `{ "asOf": "AAAA-MM-GG", "players": [ { "name", "country", "rank" } ] }`
- `draws/<lunedì>.json` — `{ "tournaments": [ { "id", "name", "location", "draw": [ { "name", "country", "seed" } ] } ] }`
  Il tabellone è nell'ordine ufficiale: due giocatori consecutivi sono una partita del primo turno (`{ "name": "BYE" }` per i bye).
  `seed`: numero = testa di serie (niente bonus Underdog); `"Q"`, `"WC"`, `"LL"` = tipo di ingresso; vuoto = ammesso direttamente senza testa di serie.
- **Nome dei tornei**: sempre `<Città> Challenger <bandiera>`, come su tennistack.com (es. `Los Angeles Challenger 🇨🇱`, `Canberra Challenger 🇦🇺`); `location` resta vuoto perché paese e città sono già nel nome.
  Nel tabellone di tennistack i numeri 1–8 prima del nome sono le teste di serie (`seed`); gli altri numeri dell'elenco sono solo l'ordine di lista.
- `results/<lunedì>.json` — `{ "tournaments": [ { "id", "status": "concluded"|"cancelled", "winner", "finalist", "semifinalists": ["…","…"] } ] }`

## Nomi e alias

I nomi si confrontano ignorando accenti, maiuscole, spazi e trattini ("Soon-Woo Kwon" = "Soonwoo Kwon"). Il nome nei tabelloni deve essere scritto come nel ranking: se in DB esiste già un giocatore con lo stesso nome ne viene riusato l'id.

Se un nome non è nel ranking ma somiglia a uno che c'è (ordine invertito, nome abbreviato, refuso) l'import è **bloccato** e il messaggio dice quale. Lo si risolve in `aliases.json`:

- `"Mac McDonald": "Mackenzie McDonald"` — è la stessa persona: il nome viene sostituito ovunque;
- `"Luca Rossi": "Luca Rossi"` — è davvero un altro giocatore: il controllo non scatta più.

I giocatori fuori dai primi 1000 senza somiglianze (esordienti, qualificati) non bloccano nulla: compaiono in un avviso nel riepilogo del bot, da guardare a colpo d'occhio.

L'app controlla da sola (job `datacheck`): domenica 20:00 e lunedì 08:00 avvisa gli admin se un torneo non ha tabellone; martedì 08:00 se un torneo della settimana prima non ha risultato. Se un giocatore sparisce da un tabellone già importato (ritiro) chi lo aveva scelto riceve un messaggio.
