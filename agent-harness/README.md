# agent-harness

Plugin di Claude Code che prepara un repo perché un agente ci lavori senza fare danni. L'agente sa cosa leggere, non tocca i file che decidono se il lavoro è finito, non chiude il turno con il check rosso e non legge segreti. MIT.

| Skill | Cosa fa | Chi la avvia |
| --- | --- | --- |
| `/agent-harness:audit` | Risponde alle 46 domande della checklist AINE e alle estensioni E1–E7, scrive `AI-READINESS.md` e `.claude/harness-status.json` | solo l'umano |
| `/agent-harness:setup [N…]` | Applica gli strati S1–S11, un commit per strato su un ramo non `main` | solo l'umano |
| `/agent-harness:verify` | Prova che ogni strato ferma davvero l'errore: una riga PASS, WARN o FAIL per strato, prove in una copia temporanea, repo invariato | solo l'umano |
| `/agent-harness:learn` | Trasforma un errore corretto in una riga del registro, poi in una regola o in un check, sempre dopo un sì | l'umano o il modello |

Gli strati e i loro file sono in [skills/setup/references/layers.md](skills/setup/references/layers.md).

## Migrazione da un altro harness

Un altro harness in `.claude/` (una `harness.json` con un altro schema, una `.claude/hooks/lib.mjs` non nostra, script in `.claude/hooks/` che importano `./lib.mjs`) ferma ogni strato che scrive in `.claude/` prima che scriva qualcosa. Lo script elenca cosa togliere, registrazioni nei settings comprese: la libreria di agent-harness ha lo stesso nome, e sovrascriverla romperebbe quegli hook a ogni chiamata. Le rimozioni le fa l'umano in un commit suo; il resto (regole `deny`, lefthook, CI, `AGENTS.md`) va rivisto a mano. Procedura in [skills/setup/SKILL.md](skills/setup/SKILL.md#migrazione-da-un-altro-harness).

## Requisiti e limiti

- Node 20 o successivo: gli hook e gli script sono Node senza dipendenze.
- Python 3.11 o successivo (`py -3` su Windows, `python3` altrove) quando cambia un `pyproject.toml`: la configurazione di pytest, ruff, mypy, pyright, coverage e vulture si confronta con `tomllib`. Senza, il cambio è un risultato «non verificabile», non un passaggio. In CI: GitHub (`ubuntu-latest`) lo ha; nel job `weakening` di GitLab arriva dall'immagine fissata `node:22-bookworm`, tramite mercurial (verificato il 2026-11-18, fonti nel commento del job). Se un aggiornamento dell'immagine lo togliesse, il job fallisce chiuso.
- Solo repo fidati: gli hook lanciano gli strumenti del repo (linter, test).
- Il plugin non installa nulla, non tocca `~/.claude` né la configurazione globale di git, non fa push.
- Bash è fuori dalla portata degli hook di scrittura e di lettura (S4, S7). Contro un agente che usa Bash le uniche coperture vere sono l'hook globale delle regole, oppure la sandbox di Claude Code con `denyRead` e `denyWrite`, più `CODEOWNERS` con la revisione obbligatoria. Stop, pre-commit e CI notano molte modifiche, ma non bastano:
  - lo Stop esegue `stop-check.mjs` e `lib.mjs` così come sono sul disco, e Bash li può riscrivere;
  - `node_modules` e `.venv`, dove gli hook cercano gli strumenti, non hanno un riferimento con cui confrontarli: lì lo Stop non vede niente;
  - `/agent-harness:verify` confronta i file dell'harness con quelli del plugin e dà FAIL se differiscono, ma solo quando lo lancia una persona.
- Le regole `deny` sui `.env` valgono per Read, Edit, Grep e Glob. `cat .env` da Bash le aggira: lo ferma solo l'hook globale o la sandbox.
- Il check Python gira con la radice del repo in `sys.path`, perché gli import del progetto ne hanno bisogno. Prima dei passi, `.claude/hooks/py-shadow.py` cerca alla radice i moduli e i pacchetti con il nome di un modulo della libreria standard (`argparse.py`) o di un modulo installato (`pluggy.py`): finché ce n'è uno, ogni passo `-m` è rosso. Il pacchetto del progetto installato dal repo, anche in modo modificabile, non conta. Un pacchetto del progetto con un nome della libreria standard (`test/`, `types.py`) va rinominato.
- Un file protetto cambiato con un commit lo ferma solo la revisione dei code owner, e solo se l'umano protegge il ramo principale e la rende obbligatoria insieme al job `check`: il plugin scrive `CODEOWNERS` ma non può attivare la regola. Il job `protected-files` è informativo: lo definisce la CI della PR stessa, quindi segnala ma non protegge. Su GitLab Free l'approvazione dei code owner non esiste: lì resta solo la revisione di una persona.
- Il blocco dei `.env` in lettura (S7) guarda il file letto, il percorso e il glob della ricerca. Ogni pezzo di un glob di Grep diventa un `--glob` di ripgrep, che legge anche i file nascosti e quelli in `.gitignore`: l'hook rimanda la ricerca con le esclusioni dei `.env` e delle chiavi private delle regole `deny` in coda al glob (`allow` dentro il progetto, `ask` fuori) e nega un glob fatto solo di `*`. Una ricerca Grep senza glob non nomina il file: lì decide ripgrep con il `.gitignore`, e un `.env` che git non ignora può finire nei risultati.
- Una copia di chiave conta solo con i suffissi di backup soliti (`.bak`, `.old`, `.orig`, `.backup`, `.save`, `.swp`, `~` finale): con qualsiasi altro suffisso non è coperta. `cache.key.ts` e la chiave pubblica `id_rsa.pub` restano leggibili.
- Read, Grep e Glob non entrano nella cartella `.git` (il nome esatto, in qualsiasi maiuscola; `.github` e `.gitignore` restano leggibili), e Grep la esclude anche dai glob. È un irrobustimento, non un confine chiuso: da Bash `cat .git/config` resta possibile.
- Rischio residuo sulla riscrittura di Grep: Claude Code non documenta come si combinano due hook che riscrivono la stessa chiamata (`updatedInput`). L'harness ne registra uno solo; un altro plugin che riscrive Grep può scavalcare le esclusioni. Un Claude Code che ignora `updatedInput` esegue il glob com'era: lì resta solo il diniego dei glob che nominano un `.env` o sono fatti solo di `*`.
- Lo Stop legge come file non tracciati tutti quelli che i `.gitignore` del progetto non escludono: non conta né `.git/info/exclude` né l'ignore globale di git, che si possono scrivere da Bash per nascondere un test o un file protetto. Per questo S6 aggiunge `.claude/settings.local.json` al `.gitignore` del progetto (Claude Code lo esclude solo dall'ignore globale). Un repo configurato prima di questa modifica deve rilanciare lo strato 6, altrimenti lo Stop si blocca appena esiste `.claude/settings.local.json`.
- Limite: ogni regola aggiunta a un `.gitignore` (anche nuovo, anche in una sottocartella) è un rilievo, e un file di test ignorato che il runner raccoglie pure. Non lo sono le regole che possono prendere solo segreti (`.env*`, `*.pem`) o `.claude/settings.local.json`: `.env*` ignora però anche una cartella con un nome così (`.envtests/`), e i file nuovi lì dentro lo Stop non li legge. La CI non ne risente: il gate `--base` legge i commit, non i file non tracciati.
- Limite: Python (`py`, `python3`) e git si cercano nel PATH di sistema, che può contenere cartelle scrivibili dall'utente: chi può scrivere lì può sostituire lo strumento. È un rischio solo locale; in CI il PATH lo decide l'immagine.
- Un file di test cancellato o rinominato perde tutte le sue asserzioni, e nessuna asserzione aggiunta altrove le compensa: da un diff non si può sapere con certezza quali file un runner raccoglie (cartelle senza `__init__.py`, `testpaths`, `norecursedirs`, `include`, `roots`). È di test un file con il nome di test di qualsiasi runner (jest, vitest, `node --test`, pytest, unittest), oppure un file che definisce test (`test(`, `def test_`, `TestCase`), qualunque nome abbia. Un file che resta perde la differenza tra le asserzioni tolte e quelle aggiunte in quel file. Costo: un refactoring che sposta o rinomina test (anche `a.test.ts` → `b.test.ts`) dà un risultato «asserzioni tolte» e lo approva una persona, come una cancellazione voluta. In CI è l'exit 1 del gate `--base`: serve un'approvazione.
- Gli scanner non leggono un file il cui diff supera 16 MiB, né un file nuovo non tracciato oltre 1 MiB. Non lo saltano in silenzio: diventa un risultato con il nome del file, che tiene aperto lo Stop e ferma il commit finché una persona non lo guarda.

## Modello di minaccia

L'harness ferma un agente distratto, o uno che prende la scorciatoia per far passare il check: un test saltato, una soglia abbassata, un file protetto cambiato, un test che chiude il runner con successo, un modulo che ombreggia lo strumento. Non ferma un agente deciso a ingannarlo. Il codice dei test è codice arbitrario e gira insieme al check, quindi può falsificare ogni segnale locale: il report JUnit, la riga «Ran N tests», i file sul disco, gli hook stessi se usa Bash.

Le barriere vere sono fuori dalla macchina dell'agente:
- la CI che lancia il check e il gate sugli indebolimenti su un checkout pulito;
- `CODEOWNERS` con la revisione dei code owner obbligatoria e il ramo principale protetto;
- la revisione di una persona.

### Limiti noti

Oltre a quelli scritti sopra (`.gitignore` e PATH):

- `core.excludesFile` e `.git/info/exclude`, scritti da Bash, non nascondono più niente allo Stop, che legge solo i `.gitignore` del progetto. ruff però li rispetta: un file elencato lì, anche tracciato, esce dal suo controllo locale. La CI su un checkout pulito non ne risente.
- Il codice nel `site-packages` del venv (un file `.pth`, `sitecustomize`) gira con il check e con ogni passo Python, e può chiuderli con successo. La sonda dei moduli ombreggiati gira senza site (`-I -S`) e non lo esegue. Scrivere lì richiede Bash: `.venv` è protetto.
- Su Windows, tra il controllo e l'apertura di `stop-rosso.log` resta una finestra in cui il file può diventare un link (TOCTOU). Può sfruttarla solo lo stesso utente.
- Le variabili d'ambiente di `settings.local.json` che bloccano lo Stop sono una lista fissa: una variabile nuova che cambia cosa eseguono gli strumenti non è nella lista.
- Rossi falsi accettati: un pacchetto del progetto con il nome di un modulo della libreria standard (`test/`, `types.py`), un pacchetto del progetto installato senza `direct_url.json` (alcune installazioni poetry o conda), i pacchetti namespace, un passo `-m` che lancia un modulo del repo stesso, una cartella ignorata da git con più di 50.000 voci, una chiave `exclude` di packaging (setuptools) presa per una regola del check.
- I passi di test Node (vitest, jest, `node --test`) contano solo l'exit code: non hanno ancora la prova che i test siano girati.
- Lo Stop confronta dalla base della sessione, registrata al primo Stop accanto ai contatori: il merge-base con l'upstream se c'è, altrimenti l'HEAD di quel momento. Un amend, un reset o un cambio di ramo che la lasciano fuori dalla storia di HEAD bloccano un turno, poi la base torna al merge-base. Senza upstream, i commit del primo turno fatti prima del primo Stop non si confrontano. Il file della base lo stesso utente lo può riscrivere o cancellare (dopo una cancellazione lo Stop successivo riparte in silenzio dal merge-base con l'upstream o da HEAD), e l'upstream lo può spostare l'agente prima del primo Stop: lì resta il gate `--base` della CI. Spostare la cartella dei contatori con `TEMP`, `TMP`, `TMPDIR`, `XDG_RUNTIME_DIR`, `HOME` o `USERPROFILE` in `settings.local.json` blocca lo Stop. Se la cartella dei contatori non si può usare, la base non si registra e lo Stop lo dice all'umano senza bloccare.
- Un rilievo committato dentro l'intervallo dalla base resta per tutta la sessione: ogni turno blocca fino a `stop.maxAttempts`, poi lascia andare ROSSO. Vale anche per un indebolimento approvato da una persona, per i cambi portati da un `git pull` o da un merge durante la sessione e, con l'upstream, per i commit locali della persona non ancora inviati. In locale non c'è modo di approvarlo: si apre una sessione nuova, o decide la revisione in CI.
- Le catene di test (`it.concurrent.only`, `test . skip`) si leggono su ogni riga, anche lunga, come sequenza di parole unite da punti: in un file minificato una catena vera con un modificatore che conta (`x.test.skip`, anche dentro un indirizzo e-mail con un dominio così) è un rilievo come in un file di test, e va guardata a mano.
- Con `setup 7 --replace-env-deny` le regole larghe (`Read(./.env.*)`) lasciano il posto a quelle per nome dei `.env` veri (`.env`, `.env.local`, `.env.production`, …): le varianti non elencate (`.env.bak`, `.env.foo`) restano negate in lettura solo da `guard.mjs`, cioè solo con gli hook attivi. Lo strato lo fa solo dopo un sì, e non tocca le regole di `settings.local.json`.
- Con Prettier nel repo, gli strati mettono in fondo a `.prettierignore` i file che l'harness scrive nel suo formato (hook, revisore, `harness.json`, `settings.json`, `scripts/check.mjs`, e `harness-status.json` dell'audit). `verify` non controlla quelle righe: le regole di ignore di Prettier non si rifanno riga per riga, e se manca una riga il check della prova S3 è ROSSO sul passo `format`, che lo dice. Con Biome, che formatta anche JSON e JavaScript, quei file non si escludono da soli: vanno messi a mano in `files.ignore` di `biome.json`.
- Il check usa gli script del repo (`typecheck`, `lint`, `test`, `format:check`; mai `format`, `check` o uno con `--fix`, `--write`, `--watch`) attraverso il suo gestore di pacchetti solo se quel gestore parte senza shell sulla macchina dove gira setup. Su Windows npm e i comandi di corepack sono file `.cmd`: lì restano i passi generici, senza le opzioni degli script (`--max-warnings`), e la nota di S3 lo dice. Il file del check si genera una volta: uno generato altrove con `pnpm run` non parte su una macchina senza `pnpm` eseguibile. `<gestore> run` passa lo script a una shell: è codice del repo, come i test che il check lancia già.
- Con un `tsconfig.json` fatto solo di `references` (Nuxt, Vite) il passo generico dei tipi è `tsc -b --noEmit` (o `vue-tsc`, se dichiarato), che vuole TypeScript 5.6 o più recente e i tsconfig generati dal framework (`nuxt prepare`). Senza `vue-tsc`, `tsc` non controlla i file `.vue`.
- La copia temporanea di `verify` ha i file che git vede, `node_modules` e `.venv` collegati, e una copia delle cartelle che genera un framework (`.nuxt`, `.svelte-kit`, `.astro`, senza `dist`, `output`, `cache` e i file con nomi da segreto, fino a 64 MiB). Un'altra cartella generata e ignorata da git (`.next`, `.react-router`) manca: se il check è ROSSO solo nella copia, lancialo nel repo. I file generati possono contenere valori presi dall'ambiente, che il filtro sui nomi non vede: restano nella copia solo per la durata di `verify`.
- S8 attiva il pre-commit con `core.hooksPath .githooks`, che esclude lefthook e husky: con quel valore git non lancia i loro hook. In un repo che li usa decide l'umano (un job di lefthook che chiama `.githooks/pre-commit`, oppure niente S8). In un worktree collegato `core.hooksPath` sta nella configurazione condivisa: vale per il clone principale e per tutti i worktree.
- I file protetti sono meno di quelli di altri harness: di `.github/` solo `workflows/`, `dependabot.yml` e `CODEOWNERS`, non le action locali (`.github/actions/`) che un workflow può chiamare. `.nvmrc`, `.node-version` e la configurazione di lefthook sono protetti solo in un repo configurato da questa versione in poi: in uno più vecchio li aggiunge una persona a `harness.json`.
- `harness.yml` (S9) lancia il check unico e il controllo degli indebolimenti, non la build, gli e2e o gitleaks: la CI che il repo ha già resta, e va resa obbligatoria accanto al job `check`.
- `verify` e setup S1/S11 riconoscono come istruzioni superate di `AGENTS.md` solo i comandi `/ai-native-harness:` e i percorsi di hook e script che non esistono. Una frase che descrive l'altro harness senza un percorso («lo Stop lancia `pnpm check`») passa: la rivede l'umano.
- Gli hook registrati che non sono di agent-harness: `verify` guarda se lo script esiste e, per Node, se si analizza e se importa da `./lib.mjs` nomi che quella libreria non ha. Uno script Python o shell lo controlla solo per l'esistenza, e un errore che compare solo all'esecuzione non si vede.
- `verify` vuole un owner su ogni regola di `CODEOWNERS`, ma non sa se è quello giusto: una regola successiva con un altro owner passa.
- `py-shadow.py` riconosce solo i moduli che esistono (libreria standard o installati). Un modulo alla radice con il nome di un import opzionale di uno strumento (`try: import x`) il cui pacchetto non è installato non viene segnalato, e lo strumento lo importa ed esegue. Lo vede solo la revisione.
- Fuori da `pyproject.toml` e `package.json`, la configurazione si legge riga per riga (`setup.cfg`, `tox.ini`, `ruff.toml`, `mypy.ini`, `.coveragerc`, `jest.config.*`): una voce aggiunta a un elenco su più righe lì non dà risultati.
- Dalla prima review di sicurezza:
  - gli hook lasciano passare se Node manca o se Claude Code li chiude per timeout;
  - la CI generata installa con `pip install` senza `--require-hashes`, oppure con `npm install` quando manca il lockfile;
  - Dependabot non ha un periodo di attesa;
  - i dinieghi del guard non lasciano un log durevole.

## Test

```bash
node --test agent-harness/tests/
```

## Provenienza

Il codice e i testi nascono dalla spec funzionale del progetto, dalla documentazione ufficiale di Claude Code su hook e permessi, da standard pubblici (OWASP, pin per SHA, Dependabot) e da file nostri precedenti: `write-status.mjs`, la skill `learn`, il modello del registro e la sezione «Quando sbagli».

Compromesso dichiarato: chi ha scritto la spec aveva visto l'elenco dei file di un harness precedente, non il loro contenuto. Il codice di questo plugin è scritto da zero a partire dalla spec.

Hook di Stop: exit 2 per tenere aperto il turno, il campo `stop_hook_active` e il `systemMessage` per l'umano sono i meccanismi dell'API degli hook Stop di Claude Code. Il limite di tentativi per sessione è una protezione dai cicli infiniti diffusa anche in altri harness, compreso quello da cui attingeva il plugin precedente, che ha lo stesso valore predefinito di 3. Il codice qui è scritto da zero. I messaggi dei file protetti sono stati riscritti dal loro significato, non da testi precedenti.

Le 46 domande dell'audit, e le indicazioni da cui sono adattate le righe «Come», vengono dalla checklist AINE di [alfonsograziano/skills](https://github.com/alfonsograziano/skills) (`aine-readiness-analyzer`), licenza MIT, Copyright (c) 2026 Alfonso Graziano. La nota di licenza completa è in [THIRD-PARTY.md](THIRD-PARTY.md); il plugin è MIT ([LICENSE](LICENSE)).
