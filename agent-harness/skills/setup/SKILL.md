---
name: setup
description: Applica a un repo fidato gli strati S1-S11 di agent-harness (AGENTS.md, configurazione unica, check unico, file protetti, check sul file e allo Stop, segreti negati, pre-commit, CI, revisore avversariale, registro degli errori), un commit per strato su un ramo dedicato. Si avvia solo a mano con /agent-harness:setup [N...].
disable-model-invocation: true
argument-hint: "[numeri degli strati, es. 1 2 3; vuoto = propone quelli mancanti]"
---

# Setup di agent-harness

`setup` crea gli strati; non corregge i FAIL del progetto. Gli strati sono descritti in [references/layers.md](references/layers.md): aprilo quando devi spiegarli o sceglierli.

## Regole

- Solo su un repo fidato: gli hook lanceranno i suoi strumenti. Chiedi conferma prima di tutto.
- Mai su `main` o `master`, mai con l'albero sporco. Se ci sei, fermati e proponi `git switch -c harness/setup`. Lo esegui solo dopo un sì.
- Un commit Conventional per strato. Niente push, niente PR.
- Non cambi `core.hooksPath` né `~/.claude`: quei passi li fa l'umano.
- I file li scrive solo lo script. Dallo strato S4 in poi l'hook nega al tool Write i file protetti: non provare ad aggirarlo.

## Procedura

1. **Scegli gli strati.**
   - Con argomenti, usa quelli.
   - Senza argomenti, leggi `strati_mancanti` in `.claude/harness-status.json`. Se manca, proponi prima `/agent-harness:audit` oppure tutti gli strati.
   - Mostra all'umano, per ogni strato proposto, una riga presa da `references/layers.md` e chiedi quali applicare.
   - L'ordine conta: S1, S2 e S3 vengono prima di S4–S6, S8 e S9. Lo script rifiuta uno strato senza i suoi prerequisiti.
2. **Applica uno strato alla volta** dalla radice del repo:

   ```bash
   node "<cartella della skill>/scripts/apply-layer.mjs" <N> [--profile node-ts|python|mixed] [--ci github|gitlab|github,gitlab|none]
   ```

   La cartella della skill è la «Base directory» che Claude Code indica all'avvio della skill. `--profile` e `--ci` servono solo allo strato 2, se il rilevamento sbaglia.

   Lo script stampa:
   - `+` per un file creato;
   - `~` per uno aggiornato;
   - `=` per uno già a posto;
   - `!` per una nota;
   - alla fine il messaggio di commit, oppure «nessuna modifica».
3. **Completa, dove serve, prima del commit:**

   | Strato | Cosa fare |
   | --- | --- |
   | S1 | Compila i `{{…}}` di `AGENTS.md` con fatti del repo: l'ordine di lettura con file che esistono, i comandi presi dal manifest, la tabella delle cartelle da `git ls-files`, dove lasciare le proposte. Resta sotto le 150 righe. Poi `git add AGENTS.md`. Se lo script elenca righe che non valgono più (comandi di un altro harness, file che non esistono), mostrale all'umano: le corregge lui, anche quelle di «Quando sbagli» che S11 elenca. |
   | S2 | Mostra `.claude/harness.json` all'umano: profili, CI, check sul file, file protetti. Se vuole cambiarlo, lo cambia lui. |
   | S3 | Mostra i passi generati e le note `!`. Con il repo fidato, lancia il check una volta e riporta l'esito: se è rosso, dillo, ma non correggere il progetto. Un check senza passi («nessun passo configurato») si rigenera rilanciando lo strato 3 dopo aver committato i test o gli strumenti che mancavano. |
   | S6 | Se `.gitignore` è cambiato, mostra la riga aggiunta (`.claude/settings.local.json`). Su un repo configurato prima che S6 la scrivesse, rilancia lo strato 6: senza, lo Stop si blocca appena esiste quel file. Se lo script si ferma perché un `.gitignore` di una sottocartella nega l'ignore di quel file (`!settings.local.json`), mostra la regola all'umano: la toglie lui, poi rilancia lo strato. |
   | S7 | Se lo script si ferma sulle regole `deny` che nascondono `.env.example` (`Read(./.env.*)`), mostra all'umano le regole e il limite che stampa: le varianti non elencate dei `.env` restano negate solo da `guard.mjs`, cioè solo con gli hook attivi. Solo dopo un sì rilancia con `--replace-env-deny`. Le regole più larghe dei `.env` del repo (`Read(./*)`, `Read(**)`) lo script non le toglie mai: le toglie o le restringe l'umano, come quelle in `settings.local.json`. |
   | S8 | Se il repo usa lefthook (o husky), dillo all'umano prima che attivi `core.hooksPath .githooks`: con quel valore git non lancia più gli hook di lefthook, e `lefthook install` lo rifiuta o lo sovrascrive. Le due strade sono chiamare `.githooks/pre-commit` da un job di `lefthook.yml` o lasciare lefthook e rinunciare a S8; decide lui. In un worktree collegato `core.hooksPath` è configurazione condivisa con il clone principale e con gli altri worktree. |
   | S9 | Mostra la riga d'installazione delle dipendenze e le note. Senza `package.json` la CI non installa dipendenze Node e Dependabot non ha la voce npm: resta solo `setup-node`, perché il check gira con node. In `CODEOWNERS` resta `@OWNER`: chiedi all'umano chi metterci. Di' anche che `harness.yml` lancia solo il check unico e il controllo degli indebolimenti: non sostituisce la CI che il repo ha già (build, e2e, gitleaks), che resta com'è e va resa obbligatoria accanto al job `check`. |

   Se lo script si ferma con «c'è la configurazione di un altro harness», segui «Migrazione da un altro harness» qui sotto.
4. **Committa** con il messaggio stampato: `git commit -m "<messaggio>"`. Se lo script dice «nessuna modifica», non c'è niente da committare.
5. **Alla fine** riporta:
   - i commit creati;
   - gli strati saltati e il perché;
   - i passi che restano all'umano:
     - S8: `git config core.hooksPath .githooks`;
     - S9: sostituire `@OWNER` in `CODEOWNERS`, proteggere il ramo principale, rendere obbligatori il job `check` e la revisione dei code owner. Il job `protected-files` è informativo, non un gate; su GitLab Free non c'è approvazione dei code owner, quindi resta solo la revisione di una persona;
     - S4–S7: gli hook valgono dalla prossima sessione o dopo averli rivisti in `/hooks`;
     - controllare tutto con `/agent-harness:verify`.

## Migrazione da un altro harness

Un repo già adattato con un altro harness (per esempio `ai-native-harness`) ha spesso `.claude/harness.json` con un altro schema e degli hook in `.claude/hooks/` che importano `./lib.mjs`, lo stesso nome della libreria di agent-harness. Sovrascriverla li romperebbe: ogni chiamata finirebbe con un `SyntaxError` all'import.

Per questo ogni strato che scrive in `.claude/` (S2–S10) si ferma prima di scrivere e stampa l'elenco esatto di cosa togliere: la `harness.json` dell'altro schema, la sua `lib.mjs`, gli script che la importano e le loro registrazioni in `.claude/settings.json` o `settings.local.json`. S1 e S11 non leggono la configurazione e proseguono.

1. Mostra l'elenco all'umano. Le rimozioni le decide e le fa lui, in un commit suo (`chore: remove the previous harness`): non toglierle da solo.
2. Il resto dell'altro harness non si tocca da solo: regole `deny`, pre-commit (per esempio lefthook), CI, sezioni di `AGENTS.md`. Fallo rivedere all'umano. S7 segnala le regole `deny` che nascondono `.env.example`, verify (S1, S11) le righe di `AGENTS.md` che nominano comandi o file dell'altro harness.
3. Rilancia lo strato.
