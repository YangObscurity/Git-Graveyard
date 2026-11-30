<p align="center">
  <img src="docs/assets/hero.svg" alt="Git-Graveyard: raise abandoned GitHub repos back to green builds with a crew of Kiro CLI skeletons. Kiroween 2026, Resurrection." width="100%">
</p>

<p align="center">
  <a href="https://github.com/YangObscurity/Git-Graveyard/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/YangObscurity/Git-Graveyard/actions/workflows/ci.yml/badge.svg"></a>
  <img alt="Kiroween 2026" src="https://img.shields.io/badge/Kiroween_2026-Resurrection-9046ff">
  <img alt="Built with Kiro" src="https://img.shields.io/badge/built_with-Kiro_specs_·_hooks_·_steering-9046ff">
  <img alt="Next.js 16" src="https://img.shields.io/badge/Next.js-16-111">
  <a href="LICENSE"><img alt="MIT" src="https://img.shields.io/badge/license-MIT-5fe3ad"></a>
</p>

<p align="center">
  <b>English</b> · <a href="README.zh-CN.md">简体中文</a>
  <br>
  <a href="#-try-it-in-two-minutes">Try it</a> ·
  <a href="#-how-a-repository-comes-back">How it works</a> ·
  <a href="#-what-you-will-see">Screens</a> ·
  <a href="#-how-kiro-builds-and-runs-it">Kiro</a> ·
  <a href="#-safety-rails">Safety</a>
</p>

---

Millions of good repositories are not broken because the idea stopped working. Their toolchain froze: a Node API that now throws, a Python 2 `xrange`, a `numpy==1.8.1` pin with no wheel for today's Python. Pointing a coding agent at that code is risky: it can leak credentials, invent a green result, or quietly delete the failing test.

**Git-Graveyard** treats a resurrection as a ceremony with a witness at every step. You paste a GitHub URL. The Necromancer exhumes the repository in a sealed container, the Planner writes a Kiro spec for the repair, a crew of skeletons (each its own `kiro-cli` session) fixes one task at a time, and an independent Warden audits every change before it merges. What you get back is a patch, a report and a replayable log, and every value in it was actually measured.

> [!IMPORTANT]
> **Real runs, recorded.** `paypal/gnomon` was resurrected live with Claude Haiku 5.5: `npm test` crashed on Node 22, one Soul-stitcher fixed it, the Warden approved it, and the repository's own tests passed in the final check. Replay it frame by frame without any API key: [`/replay/live-gnomon-haiku55`](#-try-it-in-two-minutes). A Python one too: `opendoor-labs/pyfin`, last touched in the Python 2 era, now installs and passes its own tests on Python 3.12 ([`/replay/live-pyfin-replan5-haiku55`](#-try-it-in-two-minutes)).

## ✦ Highlights

<table>
<tr>
<td width="33%" valign="top">
<img src="docs/assets/mascots/exhumer.svg" width="56" alt=""><br>
<b>A real autopsy</b><br>
<sub>Install, build and tests run for real in a locked-down container. The Death Certificate cites <code>file:line</code> and the exact error. Grimoire's static rules need no model at all.</sub>
</td>
<td width="33%" valign="top">
<img src="docs/assets/mascots/planner.svg" width="56" alt=""><br>
<b>A spec you approve</b><br>
<sub>The Planner writes a Kiro spec (<code>requirements</code> / <code>design</code> / <code>tasks</code>) for this repository. Verification steps are locked in. Nothing runs until you approve the Pact.</sub>
</td>
<td width="33%" valign="top">
<img src="docs/assets/mascots/soul-stitcher.svg" width="56" alt=""><br>
<b>A crew, not a chatbot</b><br>
<sub>Bonesetter repairs manifests, Soul-stitchers repair code, each in its own worktree and its own <code>kiro-cli</code> session with a pinned model. Watch them work live on the crypt map.</sub>
</td>
</tr>
<tr>
<td valign="top">
<img src="docs/assets/mascots/warden.svg" width="56" alt=""><br>
<b>An audit you can't skip</b><br>
<sub>A separate, read-only Warden re-runs install, build, the acceptance command and the repo's tests on every candidate. A change merges only on its approval of the exact <code>candidateSha256</code>.</sub>
</td>
<td valign="top">
<img src="docs/assets/mascots/necromancer.svg" width="56" alt=""><br>
<b>Recovers, honestly</b><br>
<sub>A failed task or a failed final check gets up to two re-plans by default (<code>GG_MAX_REPLANS=2</code>) from the real failure output. A skeleton that keeps waiting for answers is stopped after three. A step that did not run says <i>not run</i>, never <i>passed</i>.</sub>
</td>
<td valign="top">
<img src="docs/assets/mascots/scribe.svg" width="56" alt=""><br>
<b>Proof you can replay</b><br>
<sub>The Reliquary hands over <code>all.patch</code>, <code>report.md</code>, the Death Certificate and <code>events.ndjson</code>, each hash re-checked on download. History replays every recorded run offline.</sub>
</td>
</tr>
</table>

## ✦ How a repository comes back

<p align="center">
  <img src="docs/assets/pipeline.svg" alt="Exhume, Pact, Legion, Warden and Reliquary, orchestrated by the Necromancer; a failed task gets up to two re-plans by default (GG_MAX_REPLANS=2) from the real failure output." width="100%">
</p>

| Stage | What really happens | Where you see it |
|---|---|---|
| **Gate** | Paste a public GitHub URL. Grimoire's AST rules scan it instantly, with no model and no code execution. | `/` |
| **Tombstone** | Static signals with `file:line` receipts, then a live baseline in a container: install, build, tests. | `/tomb/<owner>/<repo>` |
| **Pact** | The Planner's spec and task list, with Grimoire gate, Warden audit and Scribe report locked in. You edit and approve it. | `/runs/<id>/pact` |
| **Legion** | Skeletons work in parallel. Approvals and questions come to you under **Needs you**. | `/runs/<id>/legion` |
| **Reliquary** | Outcome, before/after table, diff, task ledger and downloads with checked hashes. | `/runs/<id>/relic` |
| **Replay** | The crypt map and the Channels graph, side by side, stepping through the real event log. | `/replay/<id>` |

## ✦ What you will see

<table>
<tr>
<td colspan="2"><img src="docs/assets/screenshots/stage.webp" alt="Replay stage: the crypt map with task plots around the altar, and the Channels graph showing who handed work to whom, both driven by one timeline."><br><sub><b>Replay stage.</b> Left: tasks as plots around the altar, residents are the skeletons. Right: who talked to whom, edge width is the number of real events. One timeline drives both.</sub></td>
</tr>
<tr>
<td width="50%"><img src="docs/assets/screenshots/gate.webp" alt="Gate page"><br><sub><b>Gate.</b> Diagnose any public repo, or start a live run with an invite code.</sub></td>
<td width="50%"><img src="docs/assets/screenshots/relic.webp" alt="Reliquary page"><br><sub><b>Reliquary.</b> Outcome, before/after, the patch and verified downloads.</sub></td>
</tr>
<tr>
<td><img src="docs/assets/screenshots/pact.webp" alt="Pact page"><br><sub><b>Pact.</b> The Kiro spec trio for this run, locked verification steps, budget caps.</sub></td>
<td><img src="docs/assets/screenshots/kiro.webp" alt="Built with Kiro page"><br><sub><b>Built with Kiro.</b> Specs, steering, hooks and sessions, each count linked to its source.</sub></td>
</tr>
</table>

<details>
<summary>More screens: Tombstone, Legion, History</summary>
<br>
<img src="docs/assets/screenshots/tomb.webp" alt="Tombstone page" width="49%"> <img src="docs/assets/screenshots/legion.webp" alt="Legion page" width="49%">
<img src="docs/assets/screenshots/history.webp" alt="History page" width="49%">
</details>

## ✦ Try it in two minutes

No Docker, no Kiro credentials, no API keys. You need **Node.js 24**.

```bash
git clone https://github.com/YangObscurity/Git-Graveyard.git
cd Git-Graveyard
npm install
npm run dev        # http://localhost:3000
```

1. **Watch a real resurrection.** Open `/history`, pick **paypal/gnomon**, or go straight to [`/replay/live-gnomon-haiku55?intro=1`](http://localhost:3000/replay/live-gnomon-haiku55?intro=1) for the 10-second intro.
2. **Check the evidence.** `/runs/live-gnomon-haiku55/relic`: download the patch and report; the page re-hashes each file against the recording.
3. **Diagnose any repo.** Paste a public URL on `/`. Set `GITHUB_TOKEN` to lift GitHub's 60 requests/hour limit.
4. **Tour every state.** `/debug/ui` (UI Lab) shows each screen in loading, empty, blocked, failed and resurrected states, plus the replay stage with a three-task fixture.

<details>
<summary>Recorded runs in this repository</summary>

| Run | Repository | Models | Outcome | What was wrong |
|---|---|---|---|---|
| `live-gnomon-haiku55` | paypal/gnomon | Claude Haiku 5.5 (every role) | **resurrected** | `process.exit` handed an `Error`; Node 22 throws `ERR_INVALID_ARG_TYPE` |
| `live-pyfin-replan5-haiku55` | opendoor-labs/pyfin | Claude Haiku 5.5 (every role) | **resurrected** | Python 2 era: `numpy==1.8.1` will not build on 3.12, `setup.py` reads a missing `README.rst`, `xrange`, removed `assertEquals` aliases, `dict.keys()` compared to a list |
| `live-gulp-plumber-t40` | floatdrop/gulp-plumber | Claude Opus 5.5 | **resurrected** | `npm test` crashed with `primordials is not defined` on Node 22 |

Each folder under [`output/recorded-runs/`](output/recorded-runs/) holds the event log, Death Certificate, spec, patch and report. `preset-approvals.json` lists the run-scoped approvals the owner granted for an unattended recording.
</details>

<details>
<summary>Run the checks</summary>

```bash
npm run typecheck     # tsc --noEmit
npm test              # unit, API, UI, security and property tests (node:test + fast-check)
npm run test:golden   # byte-for-byte Grimoire golden suite
npm run test:e2e      # Playwright: Gate → Tomb → Pact → Legion → Reliquary → Replay, with axe on every page
npm run build
```
</details>

## ✦ How Kiro builds and runs it

Kiro is used twice: to **build** Git-Graveyard, and **inside** every resurrection.

| Kiro piece | In this repository | What it does |
|---|---|---|
| **Specs** | [`.kiro/specs/resurrection-engine/`](.kiro/specs/resurrection-engine/) | `requirements.md`, `design.md` and `tasks.md` drove the build wave by wave. At run time the Planner writes a fresh spec trio for each repository; you see it on the Pact page. |
| **Steering** | [`.kiro/steering/`](.kiro/steering/) | Always-on rules: honest copy, merge invariants, security boundaries and the traceable modernization rules `M1`–`M6`. |
| **Hooks** | [`.kiro/hooks/build-hooks.json`](.kiro/hooks/build-hooks.json) | Property tests on rule edits, the golden suite after tasks, and a guard that blocks writes to pinned fixtures. |
| **Agents & ACP** | [`lib/agents/templates/`](lib/agents/templates/) | Each role is a `kiro-cli acp` session with a pinned model and its own `HOME`; tools reach the container only through the MCP gateway (`sandbox_exec`). Command rules are generated from the committed policy. |
| **Not Kiro** | [`lib/grimoire/`](lib/grimoire/), [`lib/rules/`](lib/rules/) | Diagnosis and the syntax gate are deterministic AST code (`@babel/parser`, `web-tree-sitter`). No model, no invented scores. |

The **Built with Kiro** page (`/built-with-kiro`) counts every spec, steering file, hook and session, and links each number to its source.

## ✦ Safety rails

- **Target code never touches the host.** It runs only in per-run Docker boxes: pinned `@sha256` images, `--cap-drop=ALL`, `no-new-privileges`, non-root `1000:1000`, and a per-run egress proxy that allows npm, PyPI and GitHub only. No Kiro key, GitHub token or Docker socket is mounted.
- **Read-only on upstream.** Git-Graveyard never pushes, opens pull requests, files issues or comments on the repository it resurrects. An optional branch push goes only to the operator's own fork.
- **Untrusted repository input is neutralized.** A target's own `.kiro/`, `AGENTS.md`, skills and `mcp.json` are disabled before any skeleton reads the tree; symlink escapes and secrets in logs are caught.
- **Every command is classified** by a committed policy: allowed, needs your approval, or blocked. Unanswered approvals expire as denied.
- **Live runs need an invite code.** Visitors never supply API keys.

## ✦ Hosting live runs

Live resurrections need a host with Docker and `kiro-cli` signed in (`kiro-cli login`, or `KIRO_API_KEY` in the host environment only). Issue invite codes from `/admin`. For an unattended recording, `scripts/run-live-resurrection.ts --preset-approvals` grants run-scoped approvals for read-only and build/test commands and writes them next to the recording; everything else still asks.

## ✦ Known limits

- The live crew is tuned for **Node** and **Python** repositories; other ecosystems are diagnosed but not repaired.
- Web live runs re-plan at most twice by default (`GG_MAX_REPLANS=2`, configurable `0..3`; CLI runs default to once); a repository that needs deeper surgery ends `partial`, and says why.
- The demo video is still being recorded.

---

<p align="center">
  <img src="docs/assets/mascots/necromancer-done.svg" width="40" alt=""><br>
  <sub>Skeleton sessions run on Kiro CLI. Git-Graveyard is an independent project, made for Kiroween 2026. <a href="LICENSE">MIT</a>.</sub>
</p>
