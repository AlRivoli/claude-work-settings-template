---
name: security-director
description: Punto d'ingresso unico per i task di sicurezza. Dato un obiettivo (rivedere un cambiamento prima del merge, cercare vulnerabilità nel codice, fare pentest di un'app/API in esecuzione, aggiungere scanning in CI, verificare conformità NIS2/GDPR, vettare una skill di terze parti), sceglie l'approccio e la skill/subagent giusti tra review statica, Strix e vetting. Usala come coordinatore quando non sai quale strumento di sicurezza serve, o richiamala a forza per nome («security-director»).
---

# Security director — coordinatore delle skill di sicurezza

Questa skill NON esegue i test da sola: fa da **dispatcher**. Classifica l'obiettivo,
sceglie l'approccio corretto e invoca la skill o il subagent giusto. Le tre famiglie
non si sovrappongono — tienile distinte:

- **Review statica** (legge codice/diff, nessun tool esterno, read-only): gate prima del merge.
- **Test dinamico con Strix** (esegue ed exploita un bersaglio *vivo*): richiede CLI Strix + Docker + chiave LLM **e autorizzazione sul bersaglio**.
- **Vetting supply-chain** (una skill/plugin di terze parti prima di installarla).

Questo template porta con sé solo `security-reviewer`, `nis2-review` e `skill-auditor`.
Le altre voci della tabella (`owasp-security`, le skill Strix, `skillspector`) sono
**facoltative**: usale solo se sono installate. Se una manca, dillo in una riga
(«skill assente: `<nome>`») e prosegui con la review statica, senza simularla.

## Come smistare

| Obiettivo | Dove instradare |
|---|---|
| Gate di sicurezza su un cambiamento prima del merge (input/auth/PII/segreti/dipendenze) | subagent `security-reviewer` (usa `nis2-review`, più `owasp-security` se installata) |
| Solo conformità NIS2 / GDPR di un cambiamento o data flow | `nis2-review` |
| Solo review di codice sicuro contro OWASP (Top 10:2025, ASVS, LLM/Agentic) | `owasp-security` (facoltativa) |
| Trovare vulnerabilità leggendo il sorgente (white-box) | `find-security-vulnerabilities-in-code` (Strix, facoltativa) |
| Pentest di un'app web viva / staging / dev server (black-box) | `web-app-penetration-testing` (Strix, facoltativa) |
| Pentest di una API REST/GraphQL/gRPC | `api-security-testing` (Strix, facoltativa) |
| Pentest generico di app, repo, URL, dominio, IP | `penetration-testing-with-strix` (Strix, facoltativa) |
| Test mirato contro l'OWASP Top 10 | `owasp-top-10-testing` (Strix, facoltativa) |
| Decidere quale test serve a ciascun asset di un intero prodotto | `application-security-testing` (Strix, facoltativa) |
| Correggere vulnerabilità trovate da un pentest | `fix-security-vulnerabilities-with-strix` (Strix, facoltativa) |
| Aggiungere scanning di sicurezza in CI/CD | `ci-security-scanning-with-strix` (Strix, facoltativa) |
| Pentest gestito in cloud, senza Docker locale | `managed-pentesting-with-strix` (Strix, facoltativa) |
| Vettare una skill/plugin/agent di terze parti prima di installarlo | subagent `skill-auditor` (usa `skillspector` se installato, altrimenti review manuale) |

## Regole

1. **Scegli, non duplicare.** Invoca la skill/subagent esistente; non reimplementare qui la sua logica.
2. **Statico di default.** Per un cambiamento di codice parti sempre dalla review statica
   (`security-reviewer`): non serve alcun tool esterno ed è il gate prima del merge.
3. **STOP prima del test attivo.** Le skill Strix *eseguono exploit* su un bersaglio vivo.
   Prima di avviarle conferma con l'utente che: (a) ha l'**autorizzazione** a testare quel
   bersaglio, (b) le skill Strix e Strix stesso sono installati (CLI + Docker + chiave LLM o
   token app.strix.ai). Se manca l'autorizzazione, la skill o il tool, fermati e dillo — non
   simulare un pentest.
4. **Un solo intento alla volta.** In genere basta una famiglia; concatena (es. pentest →
   `fix-security-vulnerabilities-with-strix`) solo quando l'obiettivo lo richiede davvero.
5. **Integra.** Riporta verdetto e rischio residuo nel contesto del progetto, non limitarti
   a inoltrare l'output grezzo.
