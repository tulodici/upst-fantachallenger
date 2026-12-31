# 🎾 FantaChallenger di Un Podcast Sul Tennis

Fantasy game gratuito sui tornei ATP Challenger, come **Telegram Mini App**. Ogni settimana si pronostica un giocatore per ogni torneo in corso; i punti dipendono da quanto arriva lontano.

Stack: Node 22 senza framework (backend HTTP + job schedulati), PostgreSQL, frontend vanilla in italiano, deploy su Railway, dati settimanali da file JSON (`data/`, provider manuale) oppure da SportsAPI365 con `DATA_PROVIDER=sportsapi365`.

## Regolamento

1. **Scegli il Capitano.** Un giocatore tra il 201° e il 1000° del ranking ATP, in carica per 12 settimane dalla scelta (poi se ne sceglie un altro), con punti ×3.
2. **Ogni settimana scegli un giocatore per torneo** tra i partecipanti di ciascun Challenger in programma.
3. **Bonus Underdog.** Un giocatore non testa di serie vale punti ×2 (non cumulabile con il Capitano).
4. **Finestra di scelta.** Da lunedì 00:01 a martedì 15:00 (ora italiana); poi la rosa è congelata.
5. **Punti.** Vincitore 10 · Finalista 5 · Semifinalista 2.

Il testo ufficiale è in `public/app.js` (`regolamento()`) ed è lo stesso mostrato dal comando `/help` del bot.

## Avvio locale

```
npm run dev   # API finta + SQLite in memoria + dati demo, orologio fissato a lunedì 23/11/2026
              # apri http://localhost:3000/?dev=42 (utente di test, solo fuori produzione)
npm test      # test su regole, fuso orario, HMAC, flusso settimanale, quota API, provider, HTTP
```

## Deploy su Railway

1. Nuovo progetto da questo repo, con il plugin **PostgreSQL** (imposta `DATABASE_URL`).
2. Imposta le variabili di `.env.example`: `BOT_TOKEN`, `PUBLIC_URL`, `ADMIN_TELEGRAM_IDS` (`SPORTSAPI365_*` solo con `DATA_PROVIDER=sportsapi365`).
3. All'avvio il bot registra webhook e pulsante Mini App; le tabelle si creano da sole.
4. Primo avvio: `data/ranking.json` viene importato da solo.
5. Il deploy parte quando cambia una variabile (es. `DEPLOY_REV`); non c'è auto-deploy dal push.
6. `TEST_WINDOW_OPEN=1` forza la finestra sempre aperta: **va rimossa prima del lancio**.

## Comandi del bot

| Comando | Chi | Cosa fa |
|---|---|---|
| `/start` | tutti | Messaggio di benvenuto e pulsante per aprire l'app |
| `/help` | tutti | Mostra il regolamento |
| `/quota` · `/quota reset` | admin | Chiamate API usate nel mese; `reset` azzera il contatore (es. dopo il cambio chiave) |
| `/stato` | admin | Provider, utenti, ultimi job |
| `/import <job> [lunedì]` | admin | Esegue `ranking`, `draws`, `results`… (costa chiamate API) |
| `/ricalcola` | admin | Ricalcola tutti i punti |
| `/scelte` | admin | Invia l'Excel con le scelte e i punti di tutte le squadre |
| `/demo` · `/demo off` | admin | Crea o rimuove 20 squadre fittizie |
| `/reset` | admin | Elimina la propria squadra (collaudo) |
| `/azzera` | admin | Lancio: elimina squadre e tornei/risultati di prova (restano giocatori e ranking); chiede `/azzera conferma` |
| `/svuota` | admin | Elimina TUTTE le squadre (lancio); chiede conferma con `/svuota conferma` |

## Dati e job

Il provider predefinito è **manuale**: classifica, tabelloni e risultati stanno in `data/` (formato e controlli in `data/README.md`). All'avvio l'app importa solo i file cambiati, li valida e manda agli admin un riepilogo. `npm run check` esegue gli stessi controlli in locale.

| Quando (Europe/Rome) | Job | Cosa fa |
|---|---|---|
| Domenica 08:00 | `draws` (settimana dopo) | importa i tabelloni da `data/draws/` |
| Domenica 20:00, lunedì 08:00 | `datacheck` | avvisa gli admin se un torneo non ha tabellone |
| Lunedì 12:00 | `results` (settimana prima) e `ranking` | importa risultati e classifica |
| Lunedì dalle 18:00 | `reminder` | promemoria a chi ha la rosa incompleta |
| Martedì 08:00 | `recheck`, `datacheck` | completa i risultati mancanti e avvisa se mancano |
| Martedì 15:00 | `close` | snapshot delle rose e calcolo dei punti |

I file vengono compilati ogni settimana da tre attività programmate (domenica sera, lunedì mattina, martedì mattina) che fanno commit, push e deploy. Con `DATA_PROVIDER=sportsapi365` si riattiva il vecchio provider API (budget di chiamate mensile, comando `/quota`).

## Struttura del codice

| Area | Dove |
|---|---|
| Regole (punti, bonus, validazione), condivise con il frontend | `shared/rules.js` |
| Finestra lun 00:01 – mar 15:00, Europe/Rome | `src/time.js` |
| Rose, partecipanti, punti, classifica, import, scheduler, report Excel | `src/core.js` |
| Writer XLSX senza dipendenze | `src/xlsx.js` |
| Budget API (solo provider SportsAPI365) | `src/apiClient.js` |
| Provider dati (manuale, SportsAPI365, finto per i test) | `src/providers/` |
| Import dei file `data/`, controlli | `src/syncData.js`, `src/validate.js`, `scripts/check-data.js` |
| Autenticazione initData Telegram (HMAC) | `src/telegramAuth.js` |
| Bot e comandi | `src/bot.js` |
| API REST, file statici, admin con audit log | `src/server.js` |
| Mini App (Team, Tornei, Classifica) | `public/` |

## Da completare prima del lancio

- Rimuovere la variabile `TEST_WINDOW_OPEN` e le squadre demo.
- Compilare `public/privacy.html` (titolare e contatto: ora ci sono i segnaposto).
- Definire stagione, premi e archivio.
- Verificare un ciclo completo su PostgreSQL in staging (i test girano su SQLite).
