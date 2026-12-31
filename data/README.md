# Dati settimanali (provider manuale)

Senza API esterna i job `ranking`, `draws` e `results` leggono questi file. Dopo il commit si fa un nuovo deploy
(variabile `DEPLOY_REV`) e si lancia `/import ranking`, `/import draws <lunedì>` o `/import results <lunedì>` dal bot.

- `ranking.json` — `{ "asOf": "AAAA-MM-GG", "players": [ { "name", "country", "rank" } ] }`
- `draws/<lunedì>.json` — `{ "tournaments": [ { "id", "name", "location", "draw": [ { "name", "country", "seed" } ] } ] }`
  Il tabellone è nell'ordine ufficiale: due giocatori consecutivi sono una partita del primo turno (`{ "name": "BYE" }` per i bye).
  `seed`: numero = testa di serie (niente bonus Underdog); `"Q"`, `"WC"`, `"LL"` = tipo di ingresso; vuoto = ammesso direttamente senza testa di serie.
- `results/<lunedì>.json` — `{ "tournaments": [ { "id", "status": "concluded"|"cancelled", "winner", "finalist", "semifinalists": ["…","…"] } ] }`

I nomi devono avere la stessa grafia usata nel ranking: se in DB esiste già un giocatore con lo stesso nome ne viene riusato l'id.

I nomi si confrontano ignorando accenti, maiuscole, spazi e trattini ("Soon-Woo Kwon" = "Soonwoo Kwon"). Se un giocatore del tabellone non è in ranking compare un avviso: controlla che non sia una variante di grafia di uno già in `ranking.json`.

L'app controlla da sola (job `datacheck`): domenica 20:00 e lunedì 08:00 avvisa gli admin se un torneo non ha tabellone; martedì 08:00 se un torneo della settimana prima non ha risultato. Se un giocatore sparisce da un tabellone già importato (ritiro) chi lo aveva scelto riceve un messaggio.
