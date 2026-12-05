# Registro dell'harness

Ogni errore dell'agente che qualcuno ha dovuto correggere lascia qui una riga. Serve a decidere quando un errore merita una regola e quando un controllo. Procedura: `/agent-harness:learn`.

Niente segreti, nomi di persone o di clienti: descrivi il fatto, non chi.

## Misure

Aggiornate una volta al mese, o a ogni retrospettiva.

| Data | Revert | Falsi positivi |
| --- | --- | --- |
| 2026-11-20 | 0 | 0 |

- Revert: `git log --grep="^Revert" --oneline`, contando le righe.
- Falsi positivi: righe del registro che contengono «falso positivo» (un hook, una regola o un check che ha fermato una cosa giusta).

## Registro

Una riga per errore, la più recente in fondo, in questo formato:

`- AAAA-MM-GG · cosa è successo · causa: perché è successo · layer: nessuno | regola <file> | check <nome>`

La scala: alla prima occorrenza di una causa basta la riga (`layer: nessuno`). Alla seconda la causa diventa una regola in `.claude/rules/`. Se la regola si può verificare, diventa un check con un messaggio che dice cosa fare.

- 2026-11-20 · un messaggio di commit impreciso non si è potuto correggere con `--amend` · causa: l'hook delle regole nega la riscrittura dei commit; la correzione va in un commit nuovo che la dichiara nel body · layer: nessuno
- 2026-11-20 · un commit è partito con un test rosso perché era concatenato con `&&` a un grep sull'output dei test · causa: il grep riesce anche quando i test falliscono, quindi non fa da barriera; si committa solo dopo aver letto `fail 0` · layer: nessuno
- 2026-11-26 · lo strumento Edit ha trasformato le sequenze `\uXXXX` del testo nuovo in caratteri veri, e un BOM letterale stava per tornare nel codice del plugin (B10) · causa: l'Edit decodifica gli escape Unicode in `new_string`; per quei caratteri si scrive il file con uno script che li compone (`chr(92)`) · layer: check (test strutturale sugli spazi irregolari)
- 2026-12-01 · S3 generava `tsc -b --noEmit` su un tsconfig di sole references con progetti annidati: sempre rosso (TS6310) e `.tsbuildinfo` tracciati sporcati · causa: il generatore assumeva che `-b --noEmit` vada bene per ogni soluzione con references · layer: check (test setup sulle references annidate)
- 2026-12-01 · `.githooks/pre-commit` rendeva rosso `prettier --check` nel repo · causa: il filtro di `.prettierignore` guardava solo le estensioni, Prettier legge anche i file senza estensione dalla riga `#!` · layer: check (test `.prettierignore` con S8)
- 2026-12-01 · `lib.mjs` rendeva rosso ESLint nel repo (`no-control-regex`) · causa: regex con escape `\x00`-`\x1f` in un file copiato nei repo · layer: check (test strutturale `no-control-regex`)
- 2026-12-01 · nel repo Quasar il passo dei tipi era rosso solo nella copia di prova di verify · causa: `.quasar` mancava tra le cartelle generate · layer: nessuno
- 2026-12-01 · i `.dev.vars` di wrangler erano leggibili dall'agente · causa: il nome di un segreto era fissato a `.env*` · layer: check (test della guard, delle regole deny e della copia di prova sui `.dev.vars`)
