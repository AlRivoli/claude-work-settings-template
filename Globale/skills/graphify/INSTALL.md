# Installare graphify (solo la CLI, versione fissata)

Lo fa l'umano, una volta per PC. La skill non installa nulla.

## Cosa si installa

- Pacchetto PyPI **`graphifyy`** (due y), versione **0.9.106**, senza extra.
  - wheel `graphifyy-0.9.106-py3-none-any.whl`, sha256 `47fec4c527ffcc537cef289073d7c592ae8c1d803fddc5399069f2922cf286c7`
- Attenzione ai nomi: `graphify` (una y) su PyPI non esiste e chiunque potrebbe registrarlo; `graphify-cli` è di un altro autore.
- Repo: `Graphify-Labs/graphify` (il vecchio `safishamsi/graphify` rimanda lì). Licenza Apache-2.0.

## Come

In un ambiente dedicato, da un lockfile con gli hash di tutte le dipendenze (sono una trentina, 27 delle quali estensioni native `tree-sitter`: fissare solo `graphifyy` non basta).

```powershell
uv venv C:\tools\graphify\.venv --python 3.12
"graphifyy==0.9.106" | Out-File -Encoding ascii C:\tools\graphify\requirements.in
uv pip compile C:\tools\graphify\requirements.in --generate-hashes -o C:\tools\graphify\requirements.lock
# Controlla che nel lock l'hash di graphifyy sia 47fec4c5...86c7, poi:
uv pip install --python C:\tools\graphify\.venv\Scripts\python.exe --require-hashes -r C:\tools\graphify\requirements.lock
```

Poi imposta `GRAPHIFY_BACKEND=none` nelle variabili d'ambiente dell'utente. Controllo: `& 'C:\tools\graphify\.venv\Scripts\python.exe' -m graphify --version` deve stampare `graphify 0.9.106`.

Non serve aggiungere `C:\tools\graphify\.venv\Scripts` al PATH: con Smart App Control attivo (Windows 11) il launcher `graphify.exe` viene bloccato perché non è firmato, mentre `python.exe` del venv è firmato dalla Python Software Foundation. Si lancia quindi sempre `python.exe -m graphify` (dettagli in «Come si lancia» di `SKILL.md`). Verificato il 12 novembre 2026: blocchi nel registro `Microsoft-Windows-CodeIntegrity/Operational` (eventi 3033 e 3077, criterio `{0283ac0f-fff1-49ae-ada1-8a933130cad6}`), `python.exe -m graphify --version` funzionante.

Conserva `requirements.lock`: è la prova di cosa è installato.

Provato l'11 novembre 2026 su Windows 11 con uv 0.13.7 e Python 3.12: il lock ha 31 pacchetti, gli hash di `graphifyy` coincidono con quelli qui sopra, nessun SDK di provider viene installato, e `extract . --code-only`, `update .`, `query` ed `explain` funzionano con `GRAPHIFY_BACKEND=none`. Al comando di `compile` conviene aggiungere `--python C:\tools\graphify\.venv\Scripts\python.exe`, così il lock è risolto per l'interprete del venv.

## Cosa non fare

- Niente `pip install graphifyy` nel Python di sistema e niente `uv tool install`.
- Niente extra (`graphifyy[...]`): portano gli SDK dei provider di modelli, e con una chiave nell'ambiente la CLI sceglie un provider da sola.
- Niente `graphify install`, `graphify claude install`, `graphify hook install`: vedi «Comandi vietati» in `SKILL.md`.

## Aggiornare

Il progetto pubblica quasi una versione al giorno e su PyPI ha un solo proprietario. Ogni aggiornamento è una dipendenza nuova: prima un nuovo vetting con `skill-auditor`, poi si cambia la versione qui e in `SKILL.md`, poi si rigenera il lock. Non aggiornare perché esiste una versione più recente.

## Vetting del 2026-11-11

Verdetto: la sola CLI, fissata e usata sul codice locale, è adottabile con queste limitazioni; la skill originale e i comandi di installazione no. Rischi rimasti: il pacchetto non è stato letto per intero (circa 129.000 righe), le estensioni native non sono state analizzate, i segreti scritti nel codice non vengono filtrati dal grafo.
