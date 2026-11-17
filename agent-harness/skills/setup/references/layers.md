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
  - Alcune protezioni la configurazione non le può togliere: `harness.json`, i settings, gli hook, lo stato dell'audit, il revisore, la CI, i `CODEOWNERS`, `.githooks/`, `.git`, ogni `.gitattributes`, ogni `node_modules/` e `.venv/` (anche nei sottoprogetti), il file del check e, alla radice, i moduli con il nome di uno strumento Python del check (`pytest.py`, `ruff.py`, `unittest/__init__.py` e simili).
- **S3.** I passi si scelgono dalle dipendenze dichiarate. Un passo che non parte rende rosso il check.
  - Output: verde, una riga; rosso, un marcatore `::check::` e l'output per ogni passo fallito, poi il riepilogo.
  - I passi Python girano come `python -m <strumento>`, che mette la radice del repo in testa a `sys.path`. Prima di ogni passo l'interprete dice da dove verrebbe il modulo: se viene da un file del repo fuori da un venv interno al repo, il passo è rosso senza girare.
- **S4–S7.** Gli hook sono script Node senza dipendenze, lanciati da un comando fisso in `settings.json`.
  - Valgono dalla sessione successiva di Claude Code.
  - Limite: S4 e S7 non vedono Bash, né in scrittura né in lettura (`cat .env`). S6, il pre-commit e la CI notano molte modifiche, ma eseguono codice che Bash può riscrivere. Contro un agente che usa Bash le coperture vere sono l'hook globale delle regole, oppure la sandbox di Claude Code con `denyRead` e `denyWrite`, più `CODEOWNERS` con la revisione obbligatoria. `verify` dà FAIL se un file dell'harness non è quello del plugin.
- **S6.** Dopo `stop.maxAttempts` blocchi l'hook lascia andare e dice all'umano che il check è ROSSO.
  - Lo Stop legge come file non tracciati tutti quelli che i `.gitignore` del progetto non escludono: non conta né `.git/info/exclude` né l'ignore globale di git, che si possono scrivere da Bash per nascondere un test o un file protetto. Per questo S6 aggiunge `.claude/settings.local.json` al `.gitignore` del progetto (Claude Code lo esclude solo dall'ignore globale). Un repo configurato prima di questa modifica deve rilanciare lo strato 6, altrimenti lo Stop si blocca appena esiste `.claude/settings.local.json`.
  - Limite: un `.gitignore` scritto o cambiato dall'agente, anche in una sottocartella, può nascondere file nuovi allo Stop locale. La CI non ne risente: il gate `--base` legge i commit, non i file non tracciati.
  - Limite: Python (`py`, `python3`) e git si cercano nel PATH di sistema, che può contenere cartelle scrivibili dall'utente: chi può scrivere lì può sostituire lo strumento. È un rischio solo locale; in CI il PATH lo decide l'immagine.
  - Oltre al diff e ai file nuovi, lo Stop guarda i file che git ignora sotto `.claude` e `.githooks`: un file protetto lì blocca. `.claude/settings.local.json` lo scrive anche Claude Code, quindi conta il contenuto: blocca con `disableAllHooks: true` o con variabili in `env` che cambiano cosa gli hook eseguono (`NODE_OPTIONS`, `PATH`, `PYTHONPATH`, `GIT_DIR`, `HARNESS_NO_STOP_CHECK` e simili).
  - Limite: `node_modules` e `.venv` non hanno un riferimento con cui confrontarli, quindi lo Stop non li controlla. Uno strumento cambiato lì da Bash non lo vede nessuno strato.
  - Le run non presidiate saltano il check unico solo con due consensi: `stop.allowUnattendedSkip: true` e `HARNESS_NO_STOP_CHECK=1`. File protetti e indebolimenti restano controllati e bloccano anche lì.
  - Quando lascia andare con il check ROSSO, l'hook aggiunge una riga a `stop-rosso.log`, nella cartella dei contatori: `%TEMP%\agent-harness-stop\` su Windows, `$XDG_RUNTIME_DIR/agent-harness/` o, senza quella variabile, `~/.cache/agent-harness/` su Linux e macOS. La riga è `<ora UTC ISO> sessione=<sha256 del session_id, in esadecimale> stop esaurito ROSSO`: niente percorsi, niente output.
  - Una pipeline con `claude -p --output-format json` legge il `session_id` dal risultato, ne calcola lo SHA-256 (`printf '%s' "$SESSION_ID" | sha256sum`) e cerca la riga nel log: se c'è, la run è finita con il check ROSSO. `$XDG_RUNTIME_DIR` si svuota a fine sessione di login: il log va letto subito dopo la run.
  - Un file di test cancellato o rinominato perde tutte le sue asserzioni, e nessuna asserzione aggiunta altrove le compensa: da un diff non si può sapere con certezza quali file un runner raccoglie (cartelle senza `__init__.py`, `testpaths`, `norecursedirs`, `include`, `roots`). È di test un file con il nome di test di qualsiasi runner (jest, vitest, `node --test`, pytest, unittest), oppure un file che definisce test (`test(`, `def test_`, `TestCase`), qualunque nome abbia. Un file che resta perde la differenza tra le asserzioni tolte e quelle aggiunte in quel file.
  - Costo: un refactoring che sposta o rinomina test (anche `a.test.ts` → `b.test.ts`) dà un risultato «asserzioni tolte» e lo approva una persona, come una cancellazione voluta. In CI è l'exit 1 del gate `--base`: serve un'approvazione.
  - La configurazione dei test di `package.json` (il valore `jest` in cima al file) e di `pyproject.toml` (la tabella `tool.pytest`) si confronta come dato, prima e dopo la modifica: qualsiasi differenza è un risultato, con i percorsi delle chiavi cambiate. Un lato che non si legge o non si analizza, o un Python 3.11 assente, troppo vecchio o lento, dà un risultato «non verificabile», mai un passaggio. Gli altri file di configurazione (`setup.cfg`, `tox.ini`, `pytest.ini`, `jest.config.*`) restano controllati riga per riga.
- **S7.** Le regole `deny` nominano le varianti di `.env` una per una, così `.env.example`, `.env.sample` e `.env.template` restano leggibili. L'hook di lettura nega ogni altra variante agli strumenti Read, Grep e Glob, anche come cartella nel percorso (`sub/.env/creds`), e nega chiavi private e keystore (`*.pem`, `*.key`, `*.p12`, `*.pfx`, `*.jks`, `*.keystore`, `id_rsa` e gli altri `id_*`), più le copie con un suffisso di backup delle sole chiavi PEM, KEY e `id_*` (`server.key.old`, `id_rsa.bak`); le copie dei keystore non sono coperte. Regole `deny`, esclusioni di Grep e pre-commit usano la stessa lista di nomi.
  - Read, Grep e Glob non entrano nella cartella `.git` (il nome esatto, in qualsiasi maiuscola; `.github` e `.gitignore` restano leggibili), e Grep la esclude anche dai glob. È un irrobustimento, non un confine chiuso: da Bash `cat .git/config` resta possibile.
  - Limite: una copia di chiave PEM, KEY o `id_*` conta solo con i suffissi di backup soliti (`.bak`, `.old`, `.orig`, `.backup`, `.save`, `.swp`, `~` finale): con qualsiasi altro suffisso non è coperta. `cache.key.ts` e la chiave pubblica `id_rsa.pub` restano leggibili.
  - Un glob di Grep fa leggere a ripgrep anche i file nascosti e ignorati: l'hook aggiunge in coda le esclusioni dei `.env` e delle chiavi private delle regole `deny` (`allow` dentro il progetto, `ask` fuori) e nega un glob fatto solo di `*`.
  - Limite: una ricerca senza glob non nomina il file, lì decide il `.gitignore`. Due hook che riscrivono la stessa chiamata Grep non hanno un comportamento documentato: l'harness ne registra uno solo.
  - Limite: `deny` e hook valgono per gli strumenti di Claude Code. `cat .env` da Bash li aggira: lo fermano solo l'hook globale delle regole o la sandbox.
- **S8.** Lo attiva l'umano con `git config core.hooksPath .githooks`. In un worktree collegato quella configurazione è condivisa: decide l'umano.
- **S9.**
  - GitHub: action fissate per SHA con la versione in commento, `permissions: contents: read`, nessun segreto; Dependabot aggiorna i pin.
  - GitLab: immagini fissate per digest, con la data accanto al pin, aggiornate a mano. GitLab non ha un Dependabot integrato: per gli aggiornamenti automatici di solito si usa Renovate.
  - Il gate sugli indebolimenti gira contro il merge-base e rifiuta (exit 2) un percorso che differisce da un file protetto solo per maiuscole o per un punto finale.
  - Il job `protected-files` prende script e regole dal ramo base e non esegue codice della PR. È informativo, non un gate: lo definisce il file della CI della PR stessa, che quindi può cambiarlo. Se la PR tocca un file protetto, anche con un commit fatto da Bash, fallisce apposta per indicarlo a chi rivede.
  - Il gate vero è `CODEOWNERS` più la protezione del ramo con la revisione dei code owner obbligatoria. `CODEOWNERS` elenca i file protetti con il segnaposto `@OWNER`: sostituiscilo con una persona o un team. `verify` dà FAIL finché il file manca o una regola ha ancora `@OWNER`.
  - Passo umano, il plugin non può farlo: proteggi il ramo principale e rendi obbligatori il job `check` e la revisione dei code owner. Senza, `CODEOWNERS` non blocca niente.
  - GitHub: non rendere obbligatorio `protected-files`. Resta rosso per tutta la vita di una PR che tocca un file protetto, anche quelle di Dependabot, e bloccherebbe il merge anche dopo il sì.
  - GitLab: l'approvazione dei code owner esiste solo da Premium in su; su GitLab Free non c'è un gate imposto, resta solo la revisione di una persona. Il job ha `allow_failure` con `exit_codes: [1]`: «serve un'approvazione» è un avviso, così «Pipelines must succeed» non blocca il merge, mentre «non posso giudicare» (exit 2) resta rosso.
  - Da valutare, non verificato: i ruleset di GitHub con «require workflows» e, su GitLab, le pipeline execution policy o le pipeline di compliance possono imporre un job che la PR non può cambiare.
- **S10.** `/adversarial-review` lancia prima il passo deterministico, poi un subagent che ha solo Read, Grep e Glob.
  - Il comando preapprova solo `weakening.mjs` e `git rev-parse`, mai `git diff`: il diff sotto esame potrebbe chiedere `git diff --output=<file>`, che scrive dove vuole. Il diff per il revisore lo stampa `weakening.mjs --print-diff <base>`.
  - Ogni riga aggiunta a un `.gitignore`, `.ignore` o `.rgignore` è un indebolimento medio: ruff e prettier saltano quello che nominano. Vale anche per un file di ignore nuovo che ignora sé stesso in una cartella con file tracciati. `.git/info/exclude` non è nel diff: lì il limite resta.
- **S11.** La procedura è `/agent-harness:learn`.
