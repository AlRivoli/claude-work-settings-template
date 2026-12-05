# claude-work-settings-template

[Italiano](README.it.md)

A Claude Code plugin marketplace with working settings for any project and for a few stacks:
subagents, skills, a security hook, and `CLAUDE.md` templates. Third-party plugins are listed by
reference, pinned to a vetted commit, and never copied here.

Use it as it is, or keep a personal fork that pulls updates from here (see below).

## What's inside

| Plugin | Scope | Contents |
| --- | --- | --- |
| `globale` | every project (user scope) | 6 subagents (planner, implementer, test-engineer, documenter, security-reviewer, skill-auditor), skills `conventional-commits`, `nis2-review`, `security-director`, `graphify`, the `skill-install-guard` hook (it reminds the session to vet a third-party skill or plugin before installing it), and `templates/CLAUDE.md` |
| `backend-fastify` | per project | Node.js + Fastify + Zod + TypeORM: `secure-endpoint`, `typeorm-migration`, project templates |
| `frontend-vue` | per project | Vue 3: `vue-component`, `design-director`, project templates |
| `nuxt` | per project | Nuxt 3/4: `nuxt-server-route`, `nuxt-data-fetching`, project templates |
| `agent-harness` | trusted project repos, started by hand | `audit` (AI-readiness report), `setup` (layers S1-S11: AGENTS.md, single check, hooks, guardrails, CI), `verify`, `learn`: see [agent-harness/README.md](agent-harness/README.md) |
| third-party | your choice | `superpowers`, `owasp-security`, `ponytail`, `impeccable`, `design-taste-frontend`: see [THIRD-PARTY.md](THIRD-PARTY.md) |

The skills are written in Italian; agents and templates are in English.

Some agents and skills mention skills this template does not ship (`ponytail`, `wayfinder`,
`skillspector`, Strix, `superpowers`, `owasp-security`). They use them only if installed;
otherwise they say the skill is missing and carry on.

## Install

Requires the Claude Code CLI.

```sh
claude plugin marketplace add AlRivoli/claude-work-settings-template#v0.2.2 --scope user
claude plugin install globale@work-settings --scope user
```

Then copy `Globale/templates/CLAUDE.md` to `~/.claude/CLAUDE.md` if you don't have one yet, and
replace `<YOUR LANGUAGE>` with the language you want replies in.

From a clone, `install.ps1` (Windows) or `install.sh` (macOS, Linux) does the same three steps.
Each script prints every command before running it and never overwrites an existing
`~/.claude/CLAUDE.md`. Pass a GitHub source to use it instead of the local folder:

```sh
./install.sh AlRivoli/claude-work-settings-template#v0.2.2
```

```powershell
.\install.ps1 -Source AlRivoli/claude-work-settings-template#v0.2.2
```

Stack plugins go in the project that uses them, from the project folder:

```sh
claude plugin install backend-fastify@work-settings --scope project
```

Each stack plugin also has `templates/CLAUDE.md` and `templates/settings.json` to copy into the
project (`settings.json` goes in `.claude/`). The settings file declares this marketplace at the
same tag, so a teammate who opens the project is offered the same plugins.

## Third-party plugins: reduced or full

Each third-party plugin has two entries, pinned to the same commit:

- **reduced**, the default (`superpowers`, `ponytail`, …): only the skills. No hooks or scripts
  from the upstream plugin.
- **full** (`superpowers-completo`, `ponytail-completo`, …): the whole upstream plugin, with its
  hooks and scripts.

You choose at install time, and again at every update: a new commit may add hooks or change
behaviour. Install one mode or the other, never both. For example:

```sh
claude plugin install owasp-security@work-settings --scope user
```

Read the warning before you install:

- `superpowers`: telemetry on by default; `diagnosing-superpowers` reads session transcripts.
- `ponytail-completo`: puts a map of your repo's file names into the context at every session.
- `impeccable` (**optional, read the warning**): downloads and runs a binary the pinned commit does
  not cover, with telemetry on by default. The full mode got a DO NOT INSTALL verdict at vetting.
- `design-taste-frontend`: suggests unpinned `npx`/`npm install`.

Details, and the environment variables that turn these off, are in [THIRD-PARTY.md](THIRD-PARTY.md).
This template sets none of them for you.

## Updates

A release is a tag. To move to a new one, read its notes and [THIRD-PARTY.md](THIRD-PARTY.md)
(a changed `sha` means new third-party code), then register the marketplace again at the new
tag and update the plugins you use. Not yet verified: whether removing the marketplace also
uninstalls its plugins; if it does, install them again after the `add`.

```sh
claude plugin marketplace remove work-settings
claude plugin marketplace add AlRivoli/claude-work-settings-template#<new-tag> --scope user
claude plugin update globale@work-settings
```

## Keep a personal fork

Keep your own customisations (language, extra skills, private plugins) in a fork, and pull
generic updates from here. The fork keeps the marketplace name `work-settings`, so plugin ids such
as `globale@work-settings` stay the same: register only one of the two.

```sh
git remote add upstream https://github.com/AlRivoli/claude-work-settings-template.git
git remote set-url --push upstream DISABLED   # fetch only: you never push here by mistake
git fetch upstream --tags
git switch -c sync/upstream-2026-11-14
git merge upstream/main          # add --allow-unrelated-histories the first time, if the fork did not start from a clone
```

Resolve conflicts in favour of your own customisations, test, then merge the branch into your
`main`. Changes that are useful to everyone belong here, as a pull request.

## Supply chain

- Third-party plugins in this marketplace are pinned by full commit `sha`, and each `sha` was
  vetted before it was added. The one exception is `frontend-design` from the official
  marketplace, which the `frontend-vue` and `nuxt` project templates enable unpinned (see
  [THIRD-PARTY.md](THIRD-PARTY.md)). `claude plugin marketplace update` does not move a pinned `sha`: a new commit needs a
  new vetting and a new release of this template.
- This template is added by tag (`#v0.2.2`). A tag can be moved by the repository owner, so you
  trust the owner not to. If you don't want to, fork it and add your fork, or pin a commit you
  have reviewed.
- Hooks run with your permissions. The only hook in our plugins is `skill-install-guard` (Node.js):
  it reads the Bash command about to run and, for an install command, adds a reminder to vet the
  source. It does not block the command and runs nothing else.

## Harness

`agent-harness` prepares a repository for agents: an AI-readiness audit, then layers S1-S11
(AGENTS.md, a single check command, protection hooks, a Stop check, guardrails, CI pinned by SHA,
an adversarial reviewer, a learning loop), and `verify` to prove the hooks stop a real mistake.

```sh
claude plugin install agent-harness@work-settings --scope user
```

Then, in the repo, `/agent-harness:audit`, `/agent-harness:setup`, `/agent-harness:verify`, and
`/agent-harness:audit` again. Use it only on repositories you trust: audit, setup and verify run the
repository's own scripts and tests. Its limits are listed in
[agent-harness/README.md](agent-harness/README.md).

## Licence

MIT for the code in this repository, see [LICENSE](LICENSE). Third-party plugins keep their own
licence, see [THIRD-PARTY.md](THIRD-PARTY.md).
