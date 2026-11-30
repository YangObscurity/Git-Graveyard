<p align="center">
  <img src="docs/assets/hero.svg" alt="Git-Graveyard：用一队 Kiro CLI 骷髅，把废弃的 GitHub 仓库救回到构建通过。Kiroween 2026 复活赛道。" width="100%">
</p>

<p align="center">
  <a href="https://github.com/YangObscurity/Git-Graveyard/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/YangObscurity/Git-Graveyard/actions/workflows/ci.yml/badge.svg"></a>
  <img alt="Kiroween 2026" src="https://img.shields.io/badge/Kiroween_2026-Resurrection-9046ff">
  <img alt="Built with Kiro" src="https://img.shields.io/badge/built_with-Kiro_specs_·_hooks_·_steering-9046ff">
  <img alt="Next.js 16" src="https://img.shields.io/badge/Next.js-16-111">
  <a href="LICENSE"><img alt="MIT" src="https://img.shields.io/badge/license-MIT-5fe3ad"></a>
</p>

<p align="center">
  <a href="README.md">English</a> · <b>简体中文</b>
  <br>
  <a href="#-两分钟上手">上手</a> ·
  <a href="#-一个仓库是怎么复活的">原理</a> ·
  <a href="#-界面一览">界面</a> ·
  <a href="#-kiro-怎么造它也怎么驱动它">Kiro</a> ·
  <a href="#-安全边界">安全</a>
</p>

---

很多好仓库并不是想法过时了，而是工具链停在了过去：Node 新版本里会抛错的 API、Python 2 的 `xrange`、在今天的 Python 上根本没有 wheel 的 `numpy==1.8.1`。直接让编码智能体去改这种代码风险很大：可能泄露凭据，可能编出一个"全绿"的结果，也可能悄悄删掉那个失败的测试。

**Git-Graveyard** 把复活当成一场每一步都有见证的仪式。你贴一个 GitHub 地址，Necromancer 在封闭容器里把仓库挖出来做尸检；Planner 为这次修复写一份 Kiro spec；一队骷髅（每个都是独立的 `kiro-cli` 会话）一次修一个任务；独立的 Warden 在合入前审核每一处改动。最后交给你的是补丁、报告和一份可以回放的日志，里面每个数值都是真实测出来的。

> [!IMPORTANT]
> **真实运行，全程录制。** `paypal/gnomon` 已经用 Claude Haiku 5.5 真实复活：`npm test` 在 Node 22 上崩溃，一个 Soul-stitcher 修好了它，Warden 审核通过，最终检查里仓库自己的测试全部通过。不需要任何 API key 就能逐帧回放：[`/replay/live-gnomon-haiku55`](#-两分钟上手)。还有一个 Python 仓库：停在 Python 2 时代的 `opendoor-labs/pyfin`，现在能在 Python 3.12 上安装并通过它自己的测试（[`/replay/live-pyfin-replan5-haiku55`](#-两分钟上手)）。

## ✦ 亮点

<table>
<tr>
<td width="33%" valign="top">
<img src="docs/assets/mascots/exhumer.svg" width="56" alt=""><br>
<b>真实的尸检</b><br>
<sub>安装、构建、测试都在加固的容器里真实执行。死亡证明引用 <code>file:line</code> 和原始报错。Grimoire 的静态规则完全不用模型。</sub>
</td>
<td width="33%" valign="top">
<img src="docs/assets/mascots/planner.svg" width="56" alt=""><br>
<b>你来批准的 spec</b><br>
<sub>Planner 为这个仓库写一份 Kiro spec（<code>requirements</code> / <code>design</code> / <code>tasks</code>），验证步骤被锁定不可删。你批准 Pact 之前什么都不会执行。</sub>
</td>
<td width="33%" valign="top">
<img src="docs/assets/mascots/soul-stitcher.svg" width="56" alt=""><br>
<b>一支队伍，不是一个聊天机器人</b><br>
<sub>Bonesetter 修依赖清单，Soul-stitcher 修代码，各自在独立 worktree、独立 <code>kiro-cli</code> 会话、固定模型下工作。墓园地图上实时看它们干活。</sub>
</td>
</tr>
<tr>
<td valign="top">
<img src="docs/assets/mascots/warden.svg" width="56" alt=""><br>
<b>跳不过去的审核</b><br>
<sub>独立、只读的 Warden 对每个候选重新跑安装、构建、验收命令和仓库测试。只有它批准了那个确切的 <code>candidateSha256</code>，改动才能合入。</sub>
</td>
<td valign="top">
<img src="docs/assets/mascots/necromancer.svg" width="56" alt=""><br>
<b>会自我修复，也说真话</b><br>
<sub>任务失败或最终检查不过，默认最多根据真实报错重新规划两次（<code>GG_MAX_REPLANS=2</code>）；一直干等回复的骷髅在第三次时被叫停；没跑的步骤写"未运行"，绝不写"通过"。</sub>
</td>
<td valign="top">
<img src="docs/assets/mascots/scribe.svg" width="56" alt=""><br>
<b>可回放的证据</b><br>
<sub>Reliquary 交出 <code>all.patch</code>、<code>report.md</code>、死亡证明和 <code>events.ndjson</code>，下载时逐一重算哈希。History 可以离线回放每一次录制。</sub>
</td>
</tr>
</table>

## ✦ 一个仓库是怎么复活的

<p align="center">
  <img src="docs/assets/pipeline.svg" alt="Exhume、Pact、Legion、Warden、Reliquary 五个阶段由 Necromancer 统筹；任务失败时默认最多根据真实报错重新规划两次（GG_MAX_REPLANS=2）。" width="100%">
</p>

| 阶段 | 实际发生什么 | 在哪看 |
|---|---|---|
| **Gate** | 贴一个公开的 GitHub 地址。Grimoire 的 AST 规则立刻扫描，不用模型，也不执行代码。 | `/` |
| **Tombstone** | 带 `file:line` 依据的静态信号，然后在容器里跑一次真实基线：安装、构建、测试。 | `/tomb/<owner>/<repo>` |
| **Pact** | Planner 写的 spec 和任务列表，Grimoire 门禁、Warden 审核、Scribe 报告被锁定。你可以编辑并批准。 | `/runs/<id>/pact` |
| **Legion** | 骷髅们并行干活；需要你批准的命令和提问集中在 **Needs you**。 | `/runs/<id>/legion` |
| **Reliquary** | 结局、前后对比表、diff、任务台账和校验过哈希的下载。 | `/runs/<id>/relic` |
| **Replay** | 墓园地图和 Channels 关系图并排，按真实事件日志逐步回放。 | `/replay/<id>` |

## ✦ 界面一览

<table>
<tr>
<td colspan="2"><img src="docs/assets/screenshots/stage.webp" alt="回放舞台：左边任务地块围绕祭坛，右边 Channels 图显示谁把工作交给了谁，由同一条时间轴驱动。"><br><sub><b>回放舞台。</b> 左边：任务是围绕祭坛的地块，住户是骷髅。右边：谁和谁打过交道，线越粗代表真实事件越多。一条时间轴同时驱动两边。</sub></td>
</tr>
<tr>
<td width="50%"><img src="docs/assets/screenshots/gate.webp" alt="Gate 页"><br><sub><b>Gate。</b> 诊断任意公开仓库，或用邀请码发起真实运行。</sub></td>
<td width="50%"><img src="docs/assets/screenshots/relic.webp" alt="Reliquary 页"><br><sub><b>Reliquary。</b> 结局、前后对比、补丁和校验过的下载。</sub></td>
</tr>
<tr>
<td><img src="docs/assets/screenshots/pact.webp" alt="Pact 页"><br><sub><b>Pact。</b> 本次运行的 Kiro spec 三件套、锁定的验证步骤、预算上限。</sub></td>
<td><img src="docs/assets/screenshots/kiro.webp" alt="Built with Kiro 页"><br><sub><b>Built with Kiro。</b> spec、steering、hook 和会话，每个数字都链接到出处。</sub></td>
</tr>
</table>

<details>
<summary>更多界面：Tombstone、Legion、History</summary>
<br>
<img src="docs/assets/screenshots/tomb.webp" alt="Tombstone 页" width="49%"> <img src="docs/assets/screenshots/legion.webp" alt="Legion 页" width="49%">
<img src="docs/assets/screenshots/history.webp" alt="History 页" width="49%">
</details>

## ✦ 两分钟上手

不需要 Docker、不需要 Kiro 凭据、不需要任何 API key，只要 **Node.js 24**。

```bash
git clone https://github.com/YangObscurity/Git-Graveyard.git
cd Git-Graveyard
npm install
npm run dev        # http://localhost:3000
```

1. **看一次真实的复活。** 打开 `/history` 选 **paypal/gnomon**，或直接打开 [`/replay/live-gnomon-haiku55?intro=1`](http://localhost:3000/replay/live-gnomon-haiku55?intro=1) 看 10 秒开场动画。
2. **核对证据。** `/runs/live-gnomon-haiku55/relic`：下载补丁和报告，页面会把每个文件的哈希和录制时的记录重新比对。
3. **诊断任意仓库。** 在 `/` 贴一个公开地址。设置 `GITHUB_TOKEN` 可以突破 GitHub 每小时 60 次的匿名限额。
4. **看遍所有状态。** `/debug/ui`（UI Lab）展示每个页面的加载、空、阻塞、失败、复活等状态，还有一个三任务样例的回放舞台。

<details>
<summary>仓库里收录的真实录制</summary>

| 运行 | 仓库 | 模型 | 结局 | 问题所在 |
|---|---|---|---|---|
| `live-gnomon-haiku55` | paypal/gnomon | Claude Haiku 5.5（全部角色） | **resurrected** | 把 `Error` 传给了 `process.exit`，Node 22 抛出 `ERR_INVALID_ARG_TYPE` |
| `live-pyfin-replan5-haiku55` | opendoor-labs/pyfin | Claude Haiku 5.5（全部角色） | **resurrected** | Python 2 时代的仓库：`numpy==1.8.1` 在 3.12 上装不上、`setup.py` 读取不存在的 `README.rst`、`xrange`、已删除的 `assertEquals` 别名、`dict.keys()` 直接和列表比较 |
| `live-gulp-plumber-t40` | floatdrop/gulp-plumber | Claude Opus 5.5 | **resurrected** | Node 22 上 `npm test` 报 `primordials is not defined` |

[`output/recorded-runs/`](output/recorded-runs/) 下每个目录都有事件日志、死亡证明、spec、补丁和报告；`preset-approvals.json` 列出了无人值守录制时 Owner 预先批准的命令。
</details>

<details>
<summary>运行检查</summary>

```bash
npm run typecheck     # tsc --noEmit
npm test              # 单元、API、UI、安全与属性测试（node:test + fast-check）
npm run test:golden   # Grimoire 字节级 golden 测试
npm run test:e2e      # Playwright：Gate → Tomb → Pact → Legion → Reliquary → Replay，每页都跑 axe
npm run build
```
</details>

## ✦ Kiro 怎么造它，也怎么驱动它

Kiro 用在两个地方：**构建** Git-Graveyard 本身，以及**每一次**复活运行的内部。

| Kiro 能力 | 仓库里的位置 | 作用 |
|---|---|---|
| **Specs** | [`.kiro/specs/resurrection-engine/`](.kiro/specs/resurrection-engine/) | `requirements.md`、`design.md`、`tasks.md` 一波一波地驱动了整个项目的构建。运行时，Planner 为每个仓库重新写一份 spec 三件套，在 Pact 页能看到。 |
| **Steering** | [`.kiro/steering/`](.kiro/steering/) | 常驻规则：文案诚实、合入不变量、安全边界、可追溯的现代化规则 `M1`–`M6`。 |
| **Hooks** | [`.kiro/hooks/build-hooks.json`](.kiro/hooks/build-hooks.json) | 改规则时跑属性测试，任务结束后跑 golden 测试，拦截对固定样本目录的写入。 |
| **Agents 与 ACP** | [`lib/agents/templates/`](lib/agents/templates/) | 每个角色是一个 `kiro-cli acp` 会话，模型固定、`HOME` 独立；工具只能经由 MCP 网关（`sandbox_exec`）进入容器。命令规则由仓库里的策略文件生成。 |
| **不用 Kiro 的部分** | [`lib/grimoire/`](lib/grimoire/)、[`lib/rules/`](lib/rules/) | 诊断和语法门禁是确定性的 AST 代码（`@babel/parser`、`web-tree-sitter`），不用模型，不编分数。 |

**Built with Kiro** 页面（`/built-with-kiro`）统计了每一个 spec、steering 文件、hook 和会话，每个数字都链接到出处。

## ✦ 安全边界

- **目标代码碰不到宿主机。** 只在每次运行专属的 Docker 容器里执行：镜像按 `@sha256` 固定、`--cap-drop=ALL`、`no-new-privileges`、非 root 用户 `1000:1000`，出站只经由本次运行的代理，且只放行 npm、PyPI 和 GitHub。不挂载 Kiro key、GitHub token 或 Docker socket。
- **对上游只读。** 从不向被复活的仓库推送、提 PR、开 issue 或评论；可选的分支推送只去运营者自己的 fork。
- **不信任仓库自带的配置。** 目标仓库里的 `.kiro/`、`AGENTS.md`、技能和 `mcp.json` 在任何骷髅读取之前就被禁用；符号链接逃逸和日志里的密钥都会被拦截。
- **每条命令都按仓库里的策略分类**：直接放行、需要你批准、或禁止。没人回应的审批到期按拒绝处理。
- **真实运行需要邀请码。** 访客永远不需要提供 API key。

## ✦ 自己托管真实运行

真实复活需要一台装有 Docker 并已登录 `kiro-cli` 的主机（`kiro-cli login`，或只在宿主机环境变量里设置 `KIRO_API_KEY`）。在 `/admin` 签发邀请码。无人值守录制时，`scripts/run-live-resurrection.ts --preset-approvals` 会为只读和构建测试类命令授予本次运行内的批准，并把清单写在录制旁边；其他命令照样要问你。

## ✦ 已知限制

- 真实修复目前针对 **Node** 和 **Python** 仓库；其他生态只做诊断，不做修复。
- 网页端实时运行默认最多重新规划两次（`GG_MAX_REPLANS=2`，可配置 `0..3`；CLI 默认一次）；需要更大手术的仓库会以 `partial` 结束，并写明原因。
- 演示视频还在录制中。

---

<p align="center">
  <img src="docs/assets/mascots/necromancer-done.svg" width="40" alt=""><br>
  <sub>骷髅会话运行在 Kiro CLI 上。Git-Graveyard 是为 Kiroween 2026 制作的独立项目。<a href="LICENSE">MIT</a>。</sub>
</p>
