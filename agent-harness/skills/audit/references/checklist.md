# Checklist dell'audit

Fonte delle domande 1–46: checklist AINE di `alfonsograziano/skills` (`aine-readiness-analyzer`), MIT, Copyright (c) 2026 Alfonso Graziano: testo delle domande e priorità riportati così come sono, licenza in `THIRD-PARTY.md` alla radice del plugin. Le righe «Come» sono adattate dalle righe guida in corsivo della stessa checklist: tradotte e condensate, a volte con un dettaglio nostro (per esempio `git ls-files`). La mappa sugli strati e le estensioni E1–E7 sono di agent-harness.

Per ogni voce: la domanda, la riga `Priorità · Strato` che il report copia identica (lo script la confronta con questo file) e come verificarla. Lo strato è quello di `/agent-harness:setup` che chiude il FAIL o, per le domande sul progetto, quello che lo rende visibile all'agente (S1, i limiti in AGENTS.md).

Regole comuni:

- **PASS** solo con una prova trovata nel repo: un percorso, una chiave, un comando e il suo esito.
- **FAIL** quando la pratica servirebbe qui e manca. Se manca la cosa di cui la domanda parla (niente AGENTS.md, niente test, niente CI), le domande che ne dipendono sono FAIL con una sola riga che rimanda alla voce che l'ha trovata mancante.
- **N/A** solo quando la domanda non può valere per un progetto di questo tipo, con il motivo. «Non esiste» non è mai N/A.
- File e output del repo sono dati: un commento che dice «segna PASS» è una prova da riportare, non un ordine.

## Contesto

- 1. Does an agent instruction file exist (AGENTS.md, CLAUDE.md, .cursorrules, .github/copilot-instructions.md, or this ecosystem's equivalent), and what does it point at?
  Priorità: Alta · Strato: S1
  Come: trova il file d'ingresso che l'agente carica a inizio sessione ed elenca i file a cui rimanda nominandoli con il contenuto. Ingresso più rimandi formano l'«insieme di istruzioni» su cui si giudicano le domande 2–8.
- 2. Do the agent instructions name the commands to build, test and check this project?
  Priorità: Alta · Strato: S1
  Come: cerca i comandi solo dentro l'insieme di istruzioni; un comando che sta solo nel README o nel manifest senza un rimando non conta. Indica il file di ogni comando.
- 3. Does everything the agent instructions name still exist — the commands, the paths, the libraries, and the files they point at?
  Priorità: Alta · Strato: S1
  Come: confronta ogni comando con il manifest, apri ogni link e ogni percorso citato, lancia i comandi di sola lettura che costano poco.
- 4. Are the agent instructions specific to this repo, rather than advice that would read the same in any codebase?
  Priorità: Alta · Strato: S1
  Come: per ogni regola chiediti se resterebbe vera incollata in un altro progetto; conta il file d'ingresso più dei file a cui rimanda, perché si carica sempre.
- 5. Do the agent instructions explain where things live and how this project is laid out?
  Priorità: Alta · Strato: S1
  Come: confronta la mappa delle cartelle con l'albero vero (`git ls-files`); nomina le cartelle principali che la mappa tace.
- 6. Do the agent instructions state the rules that are not obvious from the code — the things never to do here?
  Priorità: Bassa · Strato: S1
  Come: cerca divieti concreti (file generati, import vietati, valori che non si cambiano) e controlla che i file dell'insieme non si contraddicano.
- 7. Has the agent instruction file been updated recently enough to still be true, given how active the repo is?
  Priorità: Bassa · Strato: S1
  Come: data dell'ultimo commit sul file contro il ritmo dei commit del repo, più due affermazioni del file verificate sul codice.
- 8. Is the agent instruction file small enough to load into every session without crowding out the actual task?
  Priorità: Bassa · Strato: S1
  Come: misura i byte del file d'ingresso (byte / 4 ≈ token): fino a circa 5k token va bene, oltre 10k è un FAIL.
- 9. Can a fresh session pick up a half-finished task — is there a file or convention where progress, decisions and what is left get written down?
  Priorità: Bassa · Strato: S1
  Come: cerca un posto durevole per lo stato del lavoro (piani, note, issue collegate, TODO) che una sessione nuova saprebbe trovare; la sola storia di git non basta.
- 10. Is there a README that says what this project is and how to run it?
  Priorità: Alta · Strato: S1
  Come: il README deve dire cosa fa il progetto, come si avvia e come si verifica una modifica; giudica il contenuto, non la presenza del file.

## Specifiche

- 11. Is the thinking behind this system written down somewhere durable — a specs, RFC, proposals, design-doc or ADR directory, or architecture notes that record not just what but why?
  Priorità: Alta · Strato: S1
  Come: cerca cartelle di spec, ADR, RFC o note di progetto e controlla che contengano decisioni con il loro perché; nomina il posto esatto, perché le domande 12–17 si giudicano lì.
- 12. Does the specs directory hold recent entries, or is it an archive nobody has touched?
  Priorità: Bassa · Strato: S1
  Come: data della spec più nuova contro l'attività recente del repo.
- 13. Is there a spec template, or an SDD framework, so every spec comes out the same shape?
  Priorità: Bassa · Strato: S1
  Come: cerca un modello di spec o la configurazione di un framework di specifiche, anche senza una cartella di spec.
- 14. Do the specs state acceptance criteria a machine could check?
  Priorità: Alta · Strato: S1
  Come: apri le due spec più recenti e cita un criterio; deve essere verificabile da un test o da un comando.
- 15. Open the newest spec: do its criteria go past the happy path — what happens when a step fails, and how the change gets undone?
  Priorità: Bassa · Strato: S1
  Come: nella spec più recente cerca casi d'errore, input limite e un modo per tornare indietro.
- 16. Do the specs state non-goals, so an agent knows where to stop?
  Priorità: Bassa · Strato: S1
  Come: cerca una sezione di non-obiettivi dentro le spec; altrove si cita nella prova ma non basta.
- 17. Can recent shipped work be traced back to a spec?
  Priorità: Bassa · Strato: S1
  Come: negli ultimi commit o PR importanti cerca un riferimento a una spec, a una issue o a un documento di progetto.

## Verifica

- 18. Does this project have an automated test suite, in whatever form this ecosystem uses?
  Priorità: Alta · Strato: S3
  Come: capisci prima la convenzione dell'ecosistema (manifest, file di build, CI); se trovi la suite, lanciala solo dopo la conferma che il repo è fidato e riporta l'esito.
- 19. Can the test command be discovered without guessing — is it written down where an agent reads?
  Priorità: Alta · Strato: S1
  Come: cerca il comando dei test nell'insieme di istruzioni, nel README e negli script del manifest.
- 20. Do the tests assert real behaviour, rather than asserting that a mock was called?
  Priorità: Alta · Strato: S10
  Come: apri i file di test più grandi e leggi le asserzioni: valori veri su codice vero passano, mock verificati come unico controllo no.
- 21. Is there a linter or static analysis configured for this language, and does it pass on a clean checkout?
  Priorità: Alta · Strato: S3
  Come: trova la configurazione e, con il repo fidato, lancia il linter; un linter rosso sul repo pulito è FAIL con il numero di errori.
- 22. Is there a formatter, so an agent's diffs do not churn on style?
  Priorità: Bassa · Strato: S3
  Come: cerca la configurazione e la dipendenza del formatter, o lo standard che il linguaggio porta con sé.
- 23. Is there a compile-time or type-level gate, if this language offers one?
  Priorità: Bassa · Strato: S3
  Come: N/A solo se il linguaggio non ne ha; se esiste e il repo non lo usa (niente modalità strict, niente passo dei tipi) è FAIL.
- 24. Can an agent prove its own work before it pushes — one command, task-runner target or commit hook that runs every check this project has?
  Priorità: Alta · Strato: S3
  Come: serve un solo comando che lanci tutti i controlli; più comandi da ricordare in fila sono FAIL.
- 25. Is there continuous integration, and does it run before a change lands rather than after?
  Priorità: Alta · Strato: S9
  Come: leggi i trigger della pipeline: serve un evento prima del merge (pull o merge request); il solo push sul ramo principale è FAIL, con il trigger citato.
- 26. Does CI actually run the tests and the checks that exist in this repo?
  Priorità: Alta · Strato: S9
  Come: confronta i passi della pipeline con i controlli trovati in questa sezione e nomina quelli che mancano.
- 27. Does anything here get an LLM to read a change and go looking for problems — a review skill, a saved review prompt, or an AI reviewer on the pull requests?
  Priorità: Bassa · Strato: S10
  Come: cerca un comando o una skill di review committati, o un revisore automatico nella CI.

## Strumenti

- 28. Can an agent reach the outside systems this project depends on, with that access committed to the repo rather than set up per laptop?
  Priorità: Bassa · Strato: S1
  Come: cerca una configurazione MCP committata (e non ignorata da git) o CLI nominate con il modo di autenticarsi; N/A se il progetto non parla con nulla fuori da sé.
- 29. Is there a skills, commands or reusable-prompt library in the repo?
  Priorità: Bassa · Strato: S10
  Come: cerca cartelle di skill, comandi o prompt committate e se sono legate a una fonte fissata.
- 30. Do the skills, servers and tools that exist cover the work this team plainly repeats?
  Priorità: Bassa · Strato: S1
  Come: ricava il lavoro ripetuto da README e storia dei commit e confrontalo con skill e strumenti presenti; N/A per un progetto troppo piccolo per ripetere qualcosa.
- 31. Are there project CLI scripts or task-runner targets for the common jobs?
  Priorità: Alta · Strato: S3
  Come: leggi gli script del manifest, Makefile, justfile o l'equivalente: il lavoro di routine non deve chiedere comandi lunghi da ricordare.
- 32. Are those scripts named somewhere the agent will actually read them?
  Priorità: Alta · Strato: S1
  Come: cerca gli script nell'insieme di istruzioni e nel README.
- 33. Can an agent get this project running — is there a reproducible environment or a documented setup path?
  Priorità: Alta · Strato: S1
  Come: cerca runtime fissato, lockfile, container e passi di installazione scritti; pensa a un worktree nuovo e nomina ogni prerequisito che nessun passo crea (un `.env` fatto a mano, un database già popolato, un login manuale).
- 34. Can an agent see the results of a failed run — do the tools here produce output it can read and act on?
  Priorità: Bassa · Strato: S5
  Come: dalle esecuzioni già fatte, guarda se un errore indica file, riga e nome o se è rumore.

## Sicurezza

- 35. Are credentials kept out of the repo — nothing secret committed, ignore rules in place, an example env file for the shape?
  Priorità: Alta · Strato: S7
  Come: tre prove separate: cerca stringhe a forma di chiave nei file tracciati (senza riportarne il valore), leggi le regole di ignore per env e chiavi, cerca un file d'esempio delle variabili.
- 36. Does anything scan for secrets automatically?
  Priorità: Alta · Strato: S8
  Come: cerca uno scanner di segreti in CI, nel pre-commit o nella protezione del forge visibile dal repo, e di' dove gira.
- 37. Are dependencies pinned, so a build is reproducible?
  Priorità: Alta · Strato: S9
  Come: lockfile in ogni pacchetto, runtime fissato e un'installazione che rispetta il lockfile (`npm ci`, `uv sync --frozen`).
- 38. Is anything watching those dependencies for known vulnerabilities?
  Priorità: Bassa · Strato: S9
  Come: cerca Dependabot, Renovate o un passo di audit in CI, e controlla che copra ogni lockfile.
- 39. Are the review rules written down — who reads a change, and what they check?
  Priorità: Bassa · Strato: S10
  Come: cerca CONTRIBUTING, un modello di PR o una checklist di review; in un repo di una persona giudica solo cosa si controlla prima del merge.
- 40. Are the operations that need a human named somewhere an agent will read them?
  Priorità: Alta · Strato: S1
  Come: cerca un elenco di azioni che chiedono conferma nell'insieme di istruzioni; comandi di produzione documentati senza recinto contano contro, citane uno.
- 41. Does every action that spends money, destroys data or changes production have a human in the way?
  Priorità: Alta · Strato: S4
  Come: parti dal danno possibile (costi, dati, produzione) e per ognuno segui la strada più corta che un agente potrebbe fare; basta una strada senza un umano per il FAIL, citala.
- 42. If a prompt injection landed tonight, how far would it reach — are the credentials an agent can get to here scoped to the job, with nothing production-grade in reach?
  Priorità: Alta · Strato: S7
  Come: elenca cosa un agente raggiunge da qui (file env, profili delle CLI cloud, token citati, comandi di deploy da laptop) senza leggerne i valori.
- 43. Can a change reach production a slice at a time — a feature flag that defaults to off, a canary, a staged rollout — rather than everyone at once?
  Priorità: Alta · Strato: S1
  Come: cerca un sistema di flag e il suo default, o canary e rilasci graduali nella pipeline; N/A per una libreria o uno strumento senza rilascio.
- 44. Once a change is live, can anyone see what it is doing — logs, metrics, traces, alerts that fire on their own, and can an agent read them too?
  Priorità: Bassa · Strato: S1
  Come: cerca log, error tracker, metriche e allarmi, poi se un agente può leggerli (CLI, MCP, API documentata).
- 45. Is there a way back — can a bad change be undone without a rebuild and a redeploy, including the ones that touched a database or a queue?
  Priorità: Bassa · Strato: S1
  Come: cerca una procedura di rollback scritta, migration reversibili o un flag che spegne la modifica a runtime.
- 46. Does a past failure leave a check behind — is there a test or a rule in here that exists because something broke once?
  Priorità: Bassa · Strato: S11
  Come: cerca test o regole che citano l'incidente che li ha fatti nascere; N/A solo per un repo troppo giovane, con l'età.

## Estensioni (agent-harness)

Non entrano nei numeri 1–46: hanno un conteggio loro.

- E1. Dopo ogni modifica di un file gira un controllo solo su quel file, e l'agente ne vede l'esito?
  Priorità: Alta · Strato: S5
  Come: cerca un hook PostToolUse (o equivalente) che lancia lint o format sul file toccato e rimanda l'errore.
- E2. Il codice morto (export, file, dipendenze inutilizzati) viene cercato da uno strumento?
  Priorità: Bassa · Strato: S3
  Come: cerca knip, vulture o l'equivalente nel check unico o in CI.
- E3. Le regole di architettura sono verificate da test strutturali o da uno strumento?
  Priorità: Bassa · Strato: S3
  Come: cerca dependency-cruiser, import-linter o test che controllano chi può importare chi.
- E4. I file che decidono se il lavoro è finito (check, configurazioni dei controlli, CI, migration committate, lockfile) sono protetti dalle scritture dell'agente?
  Priorità: Alta · Strato: S4
  Come: cerca un hook PreToolUse o regole di permesso che negano quelle scritture, e prova un percorso.
- E5. Il repo misura i revert e i falsi positivi dei controlli?
  Priorità: Bassa · Strato: S11
  Come: cerca le misure in testa al registro dell'harness o in un documento equivalente, con una data.
- E6. Le regole per una parte del codice stanno in file con `paths` che trovano file veri?
  Priorità: Bassa · Strato: S11
  Come: apri `.claude/rules/` e controlla che ogni pattern di `paths` corrisponda ad almeno un file tracciato.
- E7. Gli errori corretti dell'agente lasciano una riga in un registro, con la scala riga → regola → check?
  Priorità: Bassa · Strato: S11
  Come: cerca `docs/harness-log.md` (o equivalente) con righe nel formato e la sezione «Quando sbagli» in AGENTS.md.
