---
name: design-director
description: Punto d'ingresso unico per il lavoro grafico/UI frontend. Dato un compito di design (creare, ridisegnare, rivedere, rifinire, animare un'interfaccia, scegliere una libreria, prototipare, stress-testare una UI), sceglie e invoca la skill grafica giusta tra quelle installate. Usala come coordinatore quando non sai quale skill grafica serve, o richiamala a forza per nome («design-director») per far smistare il task.
---

# Design director — coordinatore delle skill grafiche

Questa skill NON ridisegna nulla da sola: fa da **dispatcher**. Legge il brief,
sceglie la/le skill più adatta/e, la/le invoca con il tool `Skill` e integra il
risultato. Se il task è ambiguo, chiarisci l'obiettivo in una riga prima di smistare.

Il plugin `frontend-vue` porta con sé solo `vue-component` e questa skill. Le altre
sono **facoltative**: `design-taste-frontend` e `impeccable` sono voci a parte del
marketplace (leggi il loro avviso prima di installarle), le altre si installano da
fonti tue. Invocale col nome con cui sono installate (`<plugin>:<skill>`). Se la
skill giusta non c'è, dillo in una riga («skill assente: `<nome>`») e procedi con il
giudizio migliore, senza fingere di averla usata.

## Come smistare

Identifica l'intento del brief e invoca la skill corrispondente. Più intenti →
invoca in sequenza (es. prima imposti la direzione, poi rifinisci le animazioni).

| Intento del brief | Skill da invocare |
|---|---|
| Creare un nuovo componente Vue secondo le convenzioni | `vue-component` (inclusa) |
| Direzione di design, landing / portfolio / redesign «anti-slop» | `design-taste-frontend` (facoltativa) |
| Audit, critica, polish, distillazione di una UI esistente (metodo) | `impeccable` (facoltativa) |
| Design/review/fix generico, animazioni, motion, scelta di librerie, prototipi, stress-test con dati pessimi | una skill grafica dedicata, se ne hai installata una; altrimenti giudizio migliore |

## Regole

1. **Scegli, non duplicare.** Invoca la skill esistente, non reimplementare la sua
   logica qui. Se nessuna riga calza, dillo e procedi con il giudizio migliore.
2. **Pochi passaggi.** Per un task semplice una sola skill basta; concatena solo
   quando gli intenti sono davvero distinti.
3. **Integra.** Non limitarti a inoltrare l'output della skill: ricomponilo nel
   contesto del progetto (convenzioni Vue, design system attivo).
4. **Precondizione.** Questa skill esiste solo dove `frontend-vue` è abilitato
   nel progetto; le skill facoltative solo dove sono installate. In caso
   contrario, segnalalo invece di improvvisare.
