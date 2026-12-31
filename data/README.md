# Dati settimanali (provider manuale)

Senza API esterna i job `ranking`, `draws` e `results` leggono questi file. Dopo il commit si fa un nuovo deploy
(variabile `DEPLOY_REV`) e si lancia `/import ranking`, `/import draws <lunedì>` o `/import results <lunedì>` dal bot.

- `ranking.json` — `{ "asOf": "AAAA-MM-GG", "players": [ { "name", "country", "rank" } ] }`
- `draws/<lunedì>.json` — `{ "tournaments": [ { "id", "name", "location", "draw": [ { "name", "country", "seed" } ] } ] }`
  Il tabellone è nell'ordine ufficiale: due giocatori consecutivi sono una partita del primo turno (`{ "name": "BYE" }` per i bye).
  `seed`: numero = testa di serie (niente bonus Underdog); `"Q"`, `"WC"`, `"LL"` = tipo di ingresso; vuoto = ammesso direttamente senza testa di serie.
- `results/<lunedì>.json` — `{ "tournaments": [ { "id", "status": "concluded"|"cancelled", "winner", "finalist", "semifinalists": ["…","…"] } ] }`

I nomi devono avere la stessa grafia usata nel ranking: se in DB esiste già un giocatore con lo stesso nome ne viene riusato l'id.
