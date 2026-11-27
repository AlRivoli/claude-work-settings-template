# Registro dell'harness

Ogni errore dell'agente che qualcuno ha dovuto correggere lascia qui una riga. Serve a decidere quando un errore merita una regola e quando un controllo. Procedura: `/agent-harness:learn`.

Niente segreti, nomi di persone o di clienti: descrivi il fatto, non chi.

## Misure

Aggiornate una volta al mese, o a ogni retrospettiva.

| Data | Revert | Falsi positivi |
| --- | --- | --- |
| {{YYYY-MM-DD}} | 0 | 0 |

- Revert: `git log --grep="^Revert" --oneline`, contando le righe.
- Falsi positivi: righe del registro che contengono «falso positivo» (un hook, una regola o un check che ha fermato una cosa giusta).

## Registro

Una riga per errore, la più recente in fondo, in questo formato:

`- AAAA-MM-GG · cosa è successo · causa: perché è successo · layer: nessuno | regola <file> | check <nome>`

La scala: alla prima occorrenza di una causa basta la riga (`layer: nessuno`). Alla seconda la causa diventa una regola in `.claude/rules/`. Se la regola si può verificare, diventa un check con un messaggio che dice cosa fare.

<!-- Esempio, da cancellare alla prima riga vera:
- 2026-01-15 · import del database dentro una route · causa: la regola degli strati era solo in AGENTS.md · layer: check routes-not-to-db
-->
