# Strati di agent-harness

Ogni strato chiude un modo preciso in cui l'agente sbaglia. `apply-layer.mjs <N>` lo applica; `/agent-harness:verify` lo prova.

| # | Strato | Errore che ferma | File nel repo | Prima serve |
| --- | --- | --- | --- | --- |
| S1 | `AGENTS.md`: come leggere il repo, limiti di autonomia | Legge file a caso, agisce da solo dove serviva un sì | `AGENTS.md`, riga `@AGENTS.md` in `CLAUDE.md` | — |
| S2 | Configurazione unica | Hook, CI e pre-commit con parametri diversi | `.claude/harness.json`, `.claude/hooks/lib.mjs` | — |
| S3 | Check unico | Dice «fatto» senza aver lanciato tutto | `scripts/check.mjs` o `scripts/check.py` | S2 |
| S4 | File protetti (PreToolUse) | Cambia check, configurazioni, CI, lockfile o migration per far passare un controllo | `.claude/hooks/guard.mjs`, hook in `.claude/settings.json` | S2 |
| S5 | Check sul file (PostToolUse) | Accumula errori di lint e li scopre alla fine | `.claude/hooks/file-check.mjs`, hook in `settings.json` | S2 |
| S6 | Check allo Stop | Chiude il turno con il check rosso o un test indebolito | `.claude/hooks/stop-check.mjs`, `weakening.mjs`, hook in `settings.json` | S2, S3 |
| S7 | Segreti negati | Legge `.env` o chiavi e le porta nel contesto | regole `deny` e hook di lettura in `settings.json`, `guard.mjs` | — |
| S8 | Pre-commit | Committa file rotti o un segreto | `.githooks/pre-commit`, `.claude/hooks/pre-commit.mjs` | S2 |
| S9 | CI | Un merge passa senza il check, cambia un file protetto con un commit, o entra un'action compromessa | `.github/workflows/harness.yml`, `.github/dependabot.yml` e `.github/CODEOWNERS`, oppure `.gitlab-ci.yml` e `.gitlab/CODEOWNERS` | S2, S3 |
| S10 | Revisore avversariale | Indebolisce un test o spegne un controllo in modo sottile | `.claude/agents/adversarial-reviewer.md`, `.claude/commands/adversarial-review.md`, `weakening.mjs` | — |
| S11 | Ciclo di apprendimento | Ripete lo stesso errore | `docs/harness-log.md`, sezione «Quando sbagli» in `AGENTS.md` | S1 |

## Cosa sapere per strato

- **S1.** Il modello è un punto di partenza: ogni `{{…}}` diventa un fatto del repo. I blocchi «Come leggere il repo» e «Limiti di autonomia» restano.
- **S2.** Il profilo si deduce da `package.json` e dai file Python; un repo misto li ha entrambi. Restano solo i check sul file degli strumenti che il repo dichiara.
  - Alcune protezioni la configurazione non le può togliere: `harness.json`, i settings, gli hook, lo stato dell'audit, il revisore, la CI, i `CODEOWNERS`, `.githooks/`, `.git`, ogni `.gitattributes`, `node_modules/`, `.venv/` e il file del check.
- **S3.** I passi si scelgono dalle dipendenze dichiarate. Un passo che non parte rende rosso il check.
  - Output: verde, una riga; rosso, un marcatore `::check::` e l'output per ogni passo fallito, poi il riepilogo.
- **S4–S7.** Gli hook sono script Node senza dipendenze, lanciati da un comando fisso in `settings.json`.
  - Valgono dalla sessione successiva di Claude Code.
  - Limite: S4 non vede le scritture fatte da Bash. Le coprono S6, il pre-commit e la CI.
- **S6.** Dopo `stop.maxAttempts` blocchi l'hook lascia andare e dice all'umano che il check è ROSSO.
  - Le run non presidiate saltano lo Stop solo con due consensi: `stop.allowUnattendedSkip: true` e `HARNESS_NO_STOP_CHECK=1`.
- **S7.** Le regole `deny` nominano le varianti di `.env` una per una, così `.env.example`, `.env.sample` e `.env.template` restano leggibili. L'hook di lettura nega ogni altra variante agli strumenti Read, Grep e Glob.
  - Limite: una ricerca su una cartella intera non nomina il file. Lì valgono le `deny` e il `.gitignore`.
- **S8.** Lo attiva l'umano con `git config core.hooksPath .githooks`. In un worktree collegato quella configurazione è condivisa: decide l'umano.
- **S9.**
  - GitHub: action fissate per SHA con la versione in commento, `permissions: contents: read`, nessun segreto; Dependabot aggiorna i pin.
  - GitLab: immagini fissate per digest, con la data accanto al pin, aggiornate a mano.
  - Il gate sugli indebolimenti gira contro il merge-base.
  - Il job `protected-files` prende script e regole dal ramo base e non esegue codice della PR. Se la PR cambia un file protetto, anche con un commit fatto da Bash, fallisce apposta: quel cambio lo approva una persona.
  - `CODEOWNERS` elenca i file protetti con il segnaposto `@OWNER`: sostituiscilo con una persona o un team.
  - Passo umano, il plugin non può farlo: proteggi il ramo principale e richiedi la revisione dei code owner (GitLab: approvazione dei code owner, piano Premium). Senza, `CODEOWNERS` non blocca niente.
  - Rendi obbligatori il job `check` e la revisione dei code owner, non `protected-files`: resta rosso per tutta la vita di una PR che tocca un file protetto (anche quelle di Dependabot), e da obbligatorio bloccherebbe il merge anche dopo il sì. Su GitLab, con «Pipelines must succeed» attivo succede lo stesso: decidi tu come gestirlo.
- **S10.** `/adversarial-review` lancia prima il passo deterministico, poi un subagent che ha solo Read, Grep e Glob.
- **S11.** La procedura è `/agent-harness:learn`.
