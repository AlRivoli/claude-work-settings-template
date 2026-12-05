# claude-work-settings-template

[English](README.md)

Un marketplace di plugin per Claude Code con i setting di lavoro validi per ogni progetto e per
alcuni stack: subagent, skill, un hook di sicurezza e i modelli di `CLAUDE.md`. I plugin di terzi
sono presi per riferimento, fissati a un commit verificato, e non sono mai copiati qui.

Usalo così com'è, oppure tieni un fork personale che prende gli aggiornamenti da qui (sotto).

## Cosa contiene

| Plugin | Ambito | Contenuto |
| --- | --- | --- |
| `globale` | ogni progetto (ambito utente) | 6 subagent (planner, implementer, test-engineer, documenter, security-reviewer, skill-auditor), le skill `conventional-commits`, `nis2-review`, `security-director`, `graphify`, l'hook `skill-install-guard` (ricorda alla sessione di vettare una skill o un plugin di terzi prima di installarlo) e `templates/CLAUDE.md` |
| `backend-fastify` | per progetto | Node.js + Fastify + Zod + TypeORM: `secure-endpoint`, `typeorm-migration`, modelli di progetto |
| `frontend-vue` | per progetto | Vue 3: `vue-component`, `design-director`, modelli di progetto |
| `nuxt` | per progetto | Nuxt 3/4: `nuxt-server-route`, `nuxt-data-fetching`, modelli di progetto |
| `agent-harness` | repo di progetto fidati, avvio a mano | `audit` (report di prontezza AI), `setup` (strati S1-S11: AGENTS.md, check unico, hook, guardrail, CI), `verify`, `learn`: vedi [agent-harness/README.md](agent-harness/README.md) |
| di terzi | a tua scelta | `superpowers`, `owasp-security`, `ponytail`, `impeccable`, `design-taste-frontend`: vedi [THIRD-PARTY.md](THIRD-PARTY.md) |

Le skill sono scritte in italiano; agenti e modelli in inglese.

Alcuni agenti e skill citano skill che questo template non porta con sé (`ponytail`, `wayfinder`,
`skillspector`, Strix, `superpowers`, `owasp-security`). Le usano solo se sono installate;
altrimenti dicono che manca la skill e proseguono.

## Installazione

Serve la CLI di Claude Code.

```sh
claude plugin marketplace add AlRivoli/claude-work-settings-template#v0.2.1 --scope user
claude plugin install globale@work-settings --scope user
```

Poi copia `Globale/templates/CLAUDE.md` in `~/.claude/CLAUDE.md` se non ne hai già uno, e
sostituisci `<YOUR LANGUAGE>` con la lingua in cui vuoi le risposte.

Da un clone, `install.ps1` (Windows) o `install.sh` (macOS, Linux) fanno gli stessi tre passi.
Ogni script stampa ogni comando prima di eseguirlo e non sovrascrive mai un `~/.claude/CLAUDE.md`
esistente. Passa una sorgente GitHub per usarla al posto della cartella locale:

```sh
./install.sh AlRivoli/claude-work-settings-template#v0.2.1
```

```powershell
.\install.ps1 -Source AlRivoli/claude-work-settings-template#v0.2.1
```

I plugin di stack vanno nel progetto che li usa, dalla cartella del progetto:

```sh
claude plugin install backend-fastify@work-settings --scope project
```

Ogni plugin di stack ha anche `templates/CLAUDE.md` e `templates/settings.json` da copiare nel
progetto (`settings.json` va in `.claude/`). Il file dichiara questo marketplace allo stesso tag,
così a chi apre il progetto vengono proposti gli stessi plugin.

## Plugin di terzi: ridotto o completo

Ogni plugin di terzi ha due voci, fissate allo stesso commit:

- **ridotto**, il predefinito (`superpowers`, `ponytail`, …): solo le skill, senza hook né script
  del plugin originale.
- **completo** (`superpowers-completo`, `ponytail-completo`, …): il plugin originale intero, con
  hook e script.

Scegli all'installazione, e di nuovo a ogni aggiornamento: un nuovo commit può aggiungere hook o
cambiare comportamento. Installa un modo o l'altro, mai tutti e due. Per esempio:

```sh
claude plugin install owasp-security@work-settings --scope user
```

Leggi l'avviso prima di installare:

- `superpowers`: telemetria attiva di default; `diagnosing-superpowers` legge i transcript delle
  sessioni.
- `ponytail-completo`: a ogni sessione mette nel contesto la mappa dei nomi dei file del repo.
- `impeccable` (**opzionale, leggi l'avviso**): scarica ed esegue un binario che il commit fissato
  non copre, con telemetria attiva di default. Il modo completo ha avuto il verdetto DO NOT
  INSTALL al vetting.
- `design-taste-frontend`: propone `npx`/`npm install` senza versione.

I dettagli, e le variabili d'ambiente che spengono queste funzioni, sono in
[THIRD-PARTY.md](THIRD-PARTY.md). Il template non ne imposta nessuna al posto tuo.

## Aggiornamenti

Un rilascio è un tag. Per passare a uno nuovo, leggi le sue note e [THIRD-PARTY.md](THIRD-PARTY.md)
(uno `sha` cambiato vuol dire codice di terzi nuovo), poi registra di nuovo il marketplace al
nuovo tag e aggiorna i plugin che usi. Non ancora verificato: se rimuovere il marketplace
disinstalla anche i suoi plugin; se lo fa, installali di nuovo dopo l'`add`.

```sh
claude plugin marketplace remove work-settings
claude plugin marketplace add AlRivoli/claude-work-settings-template#<nuovo-tag> --scope user
claude plugin update globale@work-settings
```

## Tenere un fork personale

Tieni le tue personalizzazioni (lingua, skill in più, plugin privati) in un fork e prendi da qui
gli aggiornamenti generici. Il fork tiene il nome di marketplace `work-settings`, così gli id dei
plugin come `globale@work-settings` restano uguali: registra solo uno dei due.

```sh
git remote add upstream https://github.com/AlRivoli/claude-work-settings-template.git
git remote set-url --push upstream DISABLED   # solo fetch: qui non si spinge mai per sbaglio
git fetch upstream --tags
git switch -c sync/upstream-2026-11-14
git merge upstream/main          # la prima volta aggiungi --allow-unrelated-histories, se il fork non è nato da un clone
```

Risolvi i conflitti a favore delle tue personalizzazioni, prova, poi unisci il ramo nel tuo
`main`. Le modifiche utili a tutti vanno qui, come pull request.

## Catena di fornitura

- I plugin di terzi di questo marketplace sono fissati con lo `sha` completo del commit, e ogni
  `sha` è stato verificato prima di entrare. L'unica eccezione è `frontend-design` del
  marketplace ufficiale, che i modelli di progetto di `frontend-vue` e `nuxt` abilitano senza
  fissarlo (vedi [THIRD-PARTY.md](THIRD-PARTY.md)). `claude plugin marketplace update` non sposta uno `sha` fissato:
  un nuovo commit chiede un nuovo vetting e un nuovo rilascio del template.
- Questo template si aggiunge per tag (`#v0.2.1`). Un tag può essere spostato dal proprietario
  del repo, quindi ti fidi che non lo faccia. Se non vuoi, fai un fork e aggiungi quello, oppure
  fissa un commit che hai letto.
- Gli hook girano con i tuoi permessi. L'unico hook dei nostri plugin è `skill-install-guard`
  (Node.js): legge il comando Bash che sta per partire e, se è un'installazione, aggiunge un
  promemoria per vettare la sorgente. Non blocca il comando e non esegue altro.

## Harness

`agent-harness` prepara un repo per gli agenti: un audit di prontezza AI, poi gli strati S1-S11
(AGENTS.md, un unico comando di check, hook di protezione, check allo Stop, guardrail, CI fissata
per SHA, revisore avversariale, ciclo di apprendimento) e `verify`, che prova che gli hook fermano
davvero un errore.

```sh
claude plugin install agent-harness@work-settings --scope user
```

Poi, nel repo, `/agent-harness:audit`, `/agent-harness:setup`, `/agent-harness:verify` e di nuovo
`/agent-harness:audit`. Usalo solo su repo di cui ti fidi: audit, setup e verify eseguono gli script
e i test del repo. I limiti sono in [agent-harness/README.md](agent-harness/README.md).

## Licenza

MIT per il codice di questo repo, vedi [LICENSE](LICENSE). I plugin di terzi tengono la loro
licenza, vedi [THIRD-PARTY.md](THIRD-PARTY.md).
