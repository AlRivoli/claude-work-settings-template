---
name: conventional-commits
description: Genera messaggi di commit Git conformi allo standard Conventional Commits (Semantic Commit Messages) e, su richiesta, esegue commit e push. Attiva questa skill ogni volta che l'utente chiede di fare un commit, scrivere o generare un messaggio di commit, committare o pushare modifiche su Git o GitHub, oppure menziona conventional commits, semantic commit, commit message, commitlint, semantic-release, standard-version, changelog automatico o semantic versioning. Se il tipo di commit (feat, fix, docs, refactor, ecc.), lo scope o la presenza di una breaking change non sono deducibili con certezza dal diff, la skill DEVE chiederli all'utente invece di indovinare, perche il tipo determina il bump di versione automatico. Supporta tre modalita - solo messaggio senza toccare il repository, commit senza push, commit con push - e se l'utente non specifica quale vuole, la skill la chiede prima di eseguire comandi che modificano il repo.
---

# Conventional Commits

Skill per produrre messaggi di commit conformi allo standard [Conventional Commits](https://www.conventionalcommits.org/) e, opzionalmente, per eseguire commit e push.

## Modalità operative

Questa skill opera in una di tre modalità. **Determinare quale prima di eseguire qualsiasi comando git che scrive.**

| Modalità | Cosa fa | Comandi git di scrittura |
|---|---|---|
| **Solo messaggio** | Produce il testo del messaggio, pronto da copiare | Nessuno |
| **Commit** | Crea il commit in locale | `git commit` |
| **Commit + push** | Crea il commit e lo invia al remoto | `git commit`, `git push` |

Se l'utente non ha specificato la modalità, **chiedila** (opzioni: "Solo il messaggio", "Crea il commit", "Commit e push"). In italiano "scrivi un commit" è ambiguo tra il testo e l'esecuzione: non assumere.

Non chiedere se l'utente è già stato esplicito ("scrivimi solo il messaggio", "fai commit e pusha", "committa senza pushare") o se ha dato un'istruzione valida per la sessione in un turno precedente.

## Formato

```
<type>[(scope)][!]: <description>

[body]

[footer(s)]
```

- **type** — obbligatorio, minuscolo, dalla tabella sotto.
- **scope** — opzionale, tra parentesi, indica l'area toccata: `feat(auth):`.
- **!** — opzionale dopo type/scope, segnala una breaking change: `feat(api)!:`.
- **description** — riga singola, imperativo presente, iniziale minuscola, **senza punto finale**, max ~72 caratteri. Scrivi "add login endpoint", non "Added login endpoint.".
- **body** — opzionale, separato da una riga vuota. Spiega il *perché* e il *cosa*, non il *come* (il come si legge nel diff). Righe wrappate a ~100 caratteri.
- **footer** — opzionale, separato da una riga vuota. Per riferimenti a issue e breaking changes.

## Tipi e impatto su SemVer

| Tipo | Quando usarlo | Bump SemVer |
|---|---|---|
| `feat` | Nuova funzionalità visibile all'utente | **minor** → `1.1.0` |
| `fix` | Correzione di un bug | **patch** → `1.0.1` |
| `perf` | Miglioramento prestazionale senza cambio di comportamento | patch |
| `refactor` | Ristrutturazione del codice, né feat né fix | nessuno |
| `docs` | Solo documentazione, commenti, README | nessuno |
| `style` | Formattazione, spazi, punti e virgola — zero cambi di logica | nessuno |
| `test` | Aggiunta o correzione di test | nessuno |
| `build` | Build system o dipendenze (npm, Maven, Docker, webpack) | nessuno |
| `ci` | Pipeline CI/CD (GitHub Actions, GitLab CI, Jenkins) | nessuno |
| `chore` | Manutenzione varia che non tocca `src/` né test | nessuno |
| `revert` | Annulla un commit precedente | dipende |

**Breaking change** — indipendente dal tipo. Si segnala con `!` dopo il type/scope e/o con il footer `BREAKING CHANGE: <spiegazione>`. Provoca il bump **major** → `2.0.0`. Il footer è più esplicito e viene estratto nel CHANGELOG: preferiscilo quando serve spiegare la migrazione.

Non inventare tipi fuori da questa lista, salvo che il progetto ne definisca altri (vedi passo 1) o l'utente lo chieda.

---

## Workflow

### 1. Rileva le convenzioni già in uso nel progetto

Le regole del repo hanno **sempre la precedenza** sui default di questa skill. Controlla in ordine:

```bash
# Configurazione commitlint (se presente, i suoi tipi/regole sono vincolanti)
ls .commitlintrc* commitlint.config.* 2>/dev/null
grep -l "commitlint" package.json 2>/dev/null

# Linee guida del progetto
ls CONTRIBUTING.md .github/CONTRIBUTING.md 2>/dev/null

# Stile dei commit recenti: lingua, uso degli scope, presenza di emoji
git log --oneline -15
```

Se trovi un `commitlint.config.js` con tipi custom o un `subject-max-length` diverso, **rispettali**. Se i commit recenti sono in italiano, scrivi in italiano; se in inglese, in inglese. Se il repo è misto o vuoto, usa l'inglese (default dello standard).

### 2. Raccogli il contesto delle modifiche

```bash
git status
git diff --staged --stat     # panoramica dei file
git diff --staged            # contenuto effettivo
```

Se lo staging è vuoto ma ci sono modifiche non tracciate, guarda `git diff` e `git status`, poi **chiedi all'utente cosa vuole mettere in staging**. Non eseguire `git add -A` o `git add .` di iniziativa: rischia di includere file che l'utente non voleva committare.

Se non c'è alcuna modifica, dillo e fermati.

### 3. Controlli di sicurezza prima di procedere

Prima di proporre un commit, ispeziona il diff staged e **segnala all'utente** (senza committare) se contiene:

- File di segreti: `.env`, `.env.local`, `*.pem`, `*.key`, `id_rsa`, credenziali cloud.
- Stringhe che sembrano chiavi API, token, password hardcoded.
- File di grandi dimensioni o artefatti di build (`dist/`, `node_modules/`, `*.log`) che di solito vanno in `.gitignore`.

In questi casi chiedi conferma esplicita prima di continuare. Un segreto committato resta nella history anche dopo la rimozione.

Verifica anche il branch:

```bash
git branch --show-current
```

Se sei su `main`/`master`/`develop` e la modalità include il push, **avvisa** l'utente che sta pushando direttamente su un branch principale e chiedi conferma — molti progetti richiedono una pull request. Se `git branch --show-current` non restituisce nulla sei in detached HEAD: segnalalo, il commit non apparterrebbe ad alcun branch.

### 4. Determina type, scope e breaking change

Inferisci il tipo dal diff usando queste euristiche:

| Segnale nel diff | Tipo probabile |
|---|---|
| Solo `*.md`, `docs/`, commenti | `docs` |
| Solo file in `test/`, `__tests__/`, `*.spec.*`, `*.test.*` | `test` |
| Solo `.github/workflows/`, `.gitlab-ci.yml` | `ci` |
| Solo `package.json`/lockfile, `Dockerfile`, config di bundler | `build` |
| Solo indentazione, virgolette, formattazione (nessuna riga logica) | `style` |
| Nuova funzione/endpoint/componente esportato | `feat` |
| Modifica a un ramo condizionale, controllo su null, correzione di off-by-one | `fix` |
| Codice spostato/rinominato senza cambio di comportamento esterno | `refactor` |

**Se il diff è ambiguo tra due tipi plausibili — tipicamente `fix` vs `refactor`, o `feat` vs `fix` — chiedi all'utente**, proponendo i 2-4 tipi più probabili. Una domanda in più costa poco; un tipo sbagliato falsa il versioning automatico e il CHANGELOG.

**Scope**: deducilo dal path comune dei file modificati (tutto in `src/auth/` → `auth`). Proponilo nel messaggio senza chiedere, ma menziona da dove l'hai preso così l'utente può correggerlo. Se i file sono sparsi su aree diverse, ometti lo scope.

**Breaking change**: chiedi esplicitamente se il diff mostra rimozione o rinomina di funzioni esportate, cambio di firma pubblica, rimozione di parametri o campi di risposta, cambio di path di un endpoint, migrazioni di database non retrocompatibili.

### 5. Verifica l'atomicità

Conventional Commits assume **un commit = una modifica logica**. Se lo staging contiene modifiche scorrelate (es. un fix di un bug *e* una nuova feature), segnalalo e proponi di splittare in più commit con `git add -p` o `git add <file>`. Se l'utente preferisce un commit unico, procedi scegliendo il tipo con impatto SemVer maggiore.

### 6. Costruisci il messaggio

Applica il formato. Non aggiungere emoji, firme o `Co-authored-by` a meno che siano già convenzione del repo (visibile da `git log`) o l'utente li richieda.

**Footer per le issue** — usa la forma già in uso nel repo, altrimenti:
- `Closes #123` / `Fixes #123` — chiude automaticamente la issue su GitHub
- `Refs: #123` — riferimento senza chiusura

### 7. Esegui

**Solo messaggio** → mostra il messaggio in un blocco di codice. Nessun comando di scrittura.

**Commit** → per messaggi multilinea usa un file temporaneo, evita problemi di escaping con virgolette e backtick:

```bash
git commit -F - << 'EOF'
feat(auth): add JWT refresh token support

Implements automatic refresh 5 minutes before expiry.

Refs: #142
EOF
```

Per un messaggio di sola riga singola va bene `git commit -m "<messaggio>"`.

**Commit + push**:

```bash
git push
# se il branch non ha upstream:
git push -u origin "$(git branch --show-current)"
```

Non usare **mai** `git push --force`. Se il push viene rifiutato per divergenza, riporta l'errore all'utente e proponi `git pull --rebase`, lasciando a lui la decisione. Non riscrivere history già pubblicata (`commit --amend`, `rebase`) su commit già pushati senza richiesta esplicita.

Se un hook pre-commit fallisce o modifica dei file, **non aggirarlo con `--no-verify`**: riporta l'output all'utente. Se l'hook ha riformattato dei file, ri-stageali e ripeti il commit.

### 8. Conferma

Mostra il messaggio finale, l'esito e l'hash:

```bash
git log -1 --oneline
```

Se hai pushato, indica branch e remote di destinazione.

---

## Esempi

Commit semplice:
```
fix(parser): handle empty input array without throwing
```

Con body e footer:
```
feat(auth): add JWT refresh token support

Active sessions were forcing a re-login every 15 minutes. Tokens are now
refreshed silently 5 minutes before expiry.

Refs: #142
```

Breaking change:
```
feat(api)!: remove deprecated /v1/users endpoint

BREAKING CHANGE: /v1/users has been removed. Clients must migrate to
/v2/users, which returns paginated results by default and requires a
`page` query parameter.
```

Revert (formato standard, `<hash>` è il commit annullato):
```
revert: feat(auth): add JWT refresh token support

This reverts commit 8f2a1c9.
```

---

## Casi particolari

- **Merge commit** — generati da git, non seguono Conventional Commits. Non riscriverli.
- **Commit di lavoro incompleto** — l'utente potrebbe volere `chore: wip`. È fuori standard: proponilo solo se lo chiede, ricordando che andrà squashato prima del merge.
- **Primo commit del repo** — `chore: initial commit` o `feat: initial implementation` a seconda del contenuto.
- **Aggiornamento dipendenze** — `build(deps): bump lodash from 4.17.20 to 4.17.21`. Se la dipendenza corregge una vulnerabilità che impatta gli utenti, valuta `fix(deps):`.
- **Solo rinomina o spostamento file** — `refactor` se il codice non cambia, `chore` se sono asset o config.

## Rapporto con changelog e release automatiche

Strumenti come `semantic-release` e `standard-version` leggono la history dei commit conformi per determinare la prossima versione e generare le note di release: `fix` → patch, `feat` → minor, `BREAKING CHANGE` → major. Questa skill si occupa **solo** dei singoli messaggi di commit. Non installa né configura questi strumenti, non modifica `CHANGELOG.md` e non crea tag, a meno che l'utente lo chieda esplicitamente.
