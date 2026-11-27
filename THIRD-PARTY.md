# Third-party plugins

**No third-party plugin is redistributed in this repository.** The only third-party text shipped
here is the question list of the AINE checklist, used by `agent-harness` (see
[Redistributed text](#redistributed-text) at the end). The entries below are references in
`.claude-plugin/marketplace.json`: when you install one, Claude Code downloads it from the
upstream repository at the pinned commit. The code you get is the authors' own, under their
licence.

Each entry was vetted at the pinned commit (static scan plus a manual read) before it was added.
A new commit means a new vetting and a new `sha` here and in `marketplace.json`.

## Modes

Every third-party plugin has two entries, pinned to the same commit:

- **reduced** (default), `<name>`: only the skill folder(s), fetched with a `git-subdir` source.
  The marketplace entry is the manifest, so the upstream plugin's hooks and scripts are not loaded.
- **full**, `<name>-completo`: the whole upstream plugin, with its hooks and scripts.

Install one mode or the other, never both: the skills would be loaded twice.

## Entries

| Plugin | What it does | Upstream | Licence | Pinned `sha` | Modes | Warning |
| --- | --- | --- | --- | --- | --- | --- |
| `superpowers` | Development methodology skills: brainstorming, plans, TDD, debugging, verification (v7.0.0) | [obra/superpowers](https://github.com/obra/superpowers) | MIT | `bb92a77741419a4ab5f06e711a283343f1ada0c3` | reduced: path `skills` · full: `superpowers-completo` | Telemetry on by default (`SUPERPOWERS_DISABLE_TELEMETRY=1` or `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` turns it off). `diagnosing-superpowers` reads session transcripts and searches GitHub. Full mode adds a SessionStart hook, scripts and a brainstorming server that loads a logo from an external host. |
| `owasp-security` | Secure-code review against OWASP Top 10:2025, ASVS 5.0, LLM and Agentic Top 10 | [agamm/claude-code-owasp](https://github.com/agamm/claude-code-owasp) | MIT | `8ac7965caa212b4a850aff8d3df0081ab3fa9eed` | reduced: path `.claude/skills/owasp-security` · full: `owasp-security-completo` | None found at vetting. |
| `ponytail` | "Write the least code that works" skills: YAGNI ladder, audit, debt, review (v5.1.0) | [DietrichGebert/ponytail](https://github.com/DietrichGebert/ponytail) | MIT | `9cc65d03aa2da1db7121b912d03596409ee340b8` | reduced: path `skills` · full: `ponytail-completo` | Full mode only: at every session start a hook puts a map of the repo's files (`git ls-files`) into the context, confidential file names included (`PONYTAIL_MAP=0` turns it off). Decline its offer to change the status line with `-ExecutionPolicy Bypass`. |
| `impeccable` | UI audit, critique and polish method | [pbakaus/impeccable](https://github.com/pbakaus/impeccable) | Apache-2.0 (see its `NOTICE.md`) | `919dbeba520df760a157fe635be62faae88d58da` | reduced: path `plugin/skills/impeccable` · full: `impeccable-completo`, path `plugin` | **Optional, read this first.** Its launcher downloads and runs a binary from the project's releases that the `sha` does not cover, and telemetry is on by default. Reduced: use it only with an engine you built yourself (`IMPECCABLE_BIN`) and `IMPECCABLE_NO_TELEMETRY=1`. Full: verdict **DO NOT INSTALL** at vetting, kept as an opt-in entry by the owner's decision. Its hooks run that binary at every session and every Edit. |
| `design-taste-frontend` | Opinionated frontend design direction ("anti-slop") | [Leonxlnx/taste-skill](https://github.com/Leonxlnx/taste-skill) | MIT | `d237dd399d57524945c0c81327da5da19f7a468d` | reduced: path `skills/taste-skill` · full: `design-taste-frontend-completo` (13 skills) | Suggests `npx` and `npm install` without a pinned version. The sites it generates load images from external hosts. |

## Not pinned by this template

The `frontend-vue` and `nuxt` project templates (`templates/settings.json`) also enable
`frontend-design@claude-plugins-official`, from Anthropic's official marketplace. It is not pinned
or vetted by this template: it follows that marketplace's updates. Remove the line if you don't
want it.

The environment variables above are suggestions: this template sets none of them. Whether to set
them is your choice.

## Redistributed text

### AINE readiness checklist

`agent-harness/skills/audit/references/checklist.md` contains the 46 questions and their
priorities from the `aine-readiness-analyzer` checklist of
[alfonsograziano/skills](https://github.com/alfonsograziano/skills), at commit
`5acc96696e415e0bd6a2682b7fa76874b009d2af`. The questions are copied as they are; the "Come"
lines, the layer mapping and the extensions E1–E7 are `agent-harness`'s own.

```text
MIT License

Copyright (c) 2026 Alfonso Graziano

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
