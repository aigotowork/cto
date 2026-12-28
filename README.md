# CTO — Claude Code Session Context Normalizer & Universal Agent Handoff

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node.js >=20](https://img.shields.io/badge/node-%3E%3D20-brightgreen.svg)](package.json)

**CTO (`cto`)** normalizes raw **Claude Code (`~/.claude/`)** sessions—including main transcripts, standalone subagents, multi-phase workflows, and project memory—into a **compact, secret-redacted, 3-tier Context Bundle** and ready-to-paste handoff prompt that **any AI coding agent** (Codex, Cursor, OpenCode, Windsurf, Aider, or a new Claude Code session) can immediately understand and continue.

> **中文简介**：当 Claude Code 因额度耗尽（403/429）、限流或异常中断导致任务停在半路时，`cto` 可以**零 API 调用**将 `~/.claude/` 中动辄数十 MB 的原始会话、子 Agent 和多阶段 Workflow 日志归一化压缩（通常压缩 **90%+**）并自动脱敏，生成结构化的三层交接上下文包（L0/L1/L2）与一键可粘贴的 Prompt，无缝交接给 **Codex、Cursor、OpenCode 或任意 Agent** 继续完成。

---

## Give This to Your AI Agent (Zero-Friction Onboarding)

Want your coding agent (Codex, Cursor, OpenCode, Windsurf, Claude Code, etc.) to install `cto`, inspect your interrupted Claude sessions, and take over automatically? Paste this single line to your agent:

```text
Read [https://raw.githubusercontent.com/aigotowork/CTO/main/SKILL.md](https://raw.githubusercontent.com/aigotowork/CTO/main/SKILL.md) and use CTO to inspect my interrupted Claude Code sessions and continue the work.
```

Once installed, any agent can also self-discover all capabilities locally via `cto --help`, `cto skill`, or `cto skill --json`.

---

## Why CTO? (Use Cases)

1. **Claude Code quota / rate-limit recovery**: Your session stopped mid-refactor with `403` / `429` / `503`. You need another agent to pick up immediately without re-explaining 20 turns of context.
2. **Multi-agent & workflow continuation**: Claude launched a multi-phase workflow or parallel subagents; some finished, some failed. CTO reconstructs the exact phase/node status (coalescing retries by logical key) so the next master agent only re-dispatches genuinely incomplete nodes.
3. **Cross-agent portability (not locked to OpenCode)**: Generate a clean `PROMPT.md` with `cto prompt` and paste it into **Codex, Cursor, Windsurf, Aider, or any LLM chat**. OpenCode auto-dispatch (`cto resume`) is an optional convenience layer.
4. **Safe, compact context**: Raw `~/.claude/` transcripts regularly hit 10–50 MB of wire noise (`api-request-blob`, `atis-latch`), massive `Read` dumps, and accidental leaked tokens. CTO strips noise, collapses `Read` outputs (enforcing *disk as source of truth*), deduplicates large tool outputs into `raw/blobs/`, and redacts secrets automatically.

---

## How It Works: 3-Tier Progressive Disclosure

CTO normalizes `~/.claude/` into `<output-dir>/.cto/` (default: `./.cto/`):

```text
.cto/
├── SKILL.md                      # Universal reading & multi-agent delegation protocol
├── index.json                    # Bundle registry & optional OpenCode dispatch tracking
└── <project>-<short-id>/
    ├── HANDOFF.md                # [L0] 3–10 KB executive entry (read first)
    ├── PROMPT.md                 # [L0] Ready-to-paste handoff prompt for any agent
    ├── manifest.json             # [L0] Machine-readable metadata & artifact index
    ├── context/                  # [L1] Selective drill-down summaries
    │   ├── timeline.md           #      Chronological turns, decisions, errors
    │   ├── files.md              #      Aggregated modified/read files & failed commands
    │   ├── memory.md             #      Consolidated project memory
    │   ├── workflows/<wf>.md     #      Workflow phases, constraints, per-node status
    │   └── subagents/agent_*.md  #      Per-subagent prompt, edits, errors, output
    └── raw/                      # [L2] Cleaned & deduplicated evidence (grep on demand)
        ├── main.cleaned.jsonl
        ├── agents/agent_*.jsonl
        └── blobs/*.txt
```

### Core Invariants
- **Zero API calls by default**: 100% deterministic extraction & compression; works offline even when all LLM quotas are exhausted. (Includes a pluggable `ContextSummarizer` TypeScript interface if you want to plug in an LLM later.)
- **Disk is source of truth**: Historical `Read` payloads are collapsed into metadata so the receiving agent always reads current files on disk.
- **Automatic secret redaction**: Masks API keys (`sk-*`), GitHub/GitLab/Slack/AWS/Google tokens, JWTs, `Bearer` tokens, private key blocks, and URL passwords across L0/L1/L2 before writing to disk.
- **Retry-aware workflow parsing**: Coalesces retried workflow nodes by logical `key` so previously failed attempts that succeeded on retry are never falsely flagged.

---

## Installation

Requires **Node.js >= 20**.

### One-command install from GitHub (Recommended)

```bash
npm install -g github:aigotowork/CTO

# Verify
cto --version
```

Or run directly without global install:

```bash
npx github:aigotowork/CTO list --failed-only
```

### From source

```bash
git clone [https://github.com/aigotowork/CTO.git](https://github.com/aigotowork/CTO.git)
cd CTO
npm install && npm run build && npm link
```

---

## Quick Start

### 1. Discover interrupted Claude sessions
```bash
cto list                  # list recent sessions (! = failed workflow, * = API/quota error)
cto list --failed-only    # show only interrupted / failed sessions
cto inspect <sessionId>   # inspect turns, files, workflows, and compression ratio
```

### 2. Export a ready-to-paste Prompt for ANY Agent (Codex, Cursor, Windsurf, etc.)
```bash
# Exports normalized bundle into <project>/.cto/ and prints a pasteable prompt
cto prompt <sessionId>

# Chinese prompt + save to file + extra instruction
cto prompt --latest --failed-only --lang zh -m "Prioritize failing tests" --save ./handoff.md

# Print prompt from an already-exported bundle directory
cto prompt ./.cto/<project>-<short-id>
```

### 3. Export a standalone 3-tier Context Bundle
```bash
# Exports into ./.cto/<slug>/ (plus ./.cto/SKILL.md and PROMPT.md)
cto export <sessionId>

# Custom directory, skip L2 raw streams
cto export --latest --project myapp -o ./handoff-out --no-raw
```

### 4. Optional: One-Click Takeover in OpenCode
```bash
# Configure default model once (saved in ~/.config/cto/config.json)
cto config set defaultModel <provider/model>

# Preview failed sessions from the last 24h
cto resume --failed-only --since 24h --dry-run

# Export into each project's .cto/ and dispatch OpenCode master agents in parallel
cto resume --failed-only --since 24h

# Monitor live status & token usage across all dispatched projects
cto status
```

### 5. Agent Skill Self-Discovery
```bash
cto skill                        # print full Markdown skill guide
cto skill --json                 # machine-readable command & tier manifest
cto skill install ~/.claude/skills/cto   # install SKILL.md into any agent's skill directory
```

---

## CLI Reference

| Command | Description |
| :--- | :--- |
| `cto list [-p <substr>] [-n <count>] [--failed-only] [--json]` | Discover Claude Code sessions in `~/.claude/` (`!` = unrecovered workflow failure, `*` = API/quota error). |
| `cto inspect <sessionId> [--json]` | Show turns, modified files, workflows, subagents, and compression stats. |
| `cto export [sessionId] [-o <dir>] [--latest] [-p <substr>] [--no-raw] [--no-skill] [--no-redact] [--json]` | Export a redacted 3-tier Context Bundle (`HANDOFF.md`, `PROMPT.md`, `context/`, `raw/`, `.cto/SKILL.md`). |
| `cto prompt [sessionId\|bundleDir] [--latest] [--failed-only] [--lang en\|zh] [-m <text>] [--save <file>] [--json]` | Export (if needed) and output a ready-to-paste handoff prompt for any coding agent. |
| `cto resume [sessionId...] [--failed-only] [--since <24h>] [-p <substr>] [--dry-run] [--force] [--agent <name>] [--model <spec>] [--json]` | *(OpenCode)* Export into each `<project>/.cto/` and dispatch a master agent via `@opencode/client`. |
| `cto status [-p <substr>] [--json]` | *(OpenCode)* Inspect live status and token usage of all dispatched resume sessions. |
| `cto config [get\|set\|unset\|path] [key] [value]` | Manage defaults (`defaultModel`, `defaultAgent`, `defaultServerUrl`) in `~/.config/cto/config.json`. |
| `cto skill [show\|install <dir>] [--json]` | Print or install the CTO Agent Skill guide (alias: `cto skills`). |

Global option: `--claude-dir <path>` overrides `~/.claude` (useful for backups, remote copies, or testing).

---

## Programmatic TypeScript SDK

```ts
import {
  listSessions,
  exportSession,
  resumeSessions,
  type ContextSummarizer,
} from "cto";

const sessions = await listSessions({ failedOnly: true });
const bundle = await exportSession({
  sessionId: sessions[0]!.sessionId,
  outputRoot: "./.cto",
  // Optional custom LLM summarizer:
  // summarizer: myCustomSummarizer,
});

console.log(bundle.handoffPrompt);
```

---

## FAQ

- **Does CTO require any LLM API key or spend tokens?**
  No. Extraction, compression, workflow reconstruction, and secret redaction are 100% deterministic and offline.
- **Does CTO only work with OpenCode?**
  No. `cto export` and `cto prompt` produce universal Markdown/JSON bundles and prompts for **Codex, Cursor, Windsurf, Aider, Claude Code, or any agent**. OpenCode `cto resume` / `cto status` is an optional convenience adapter.
- **Will `.cto/` leak secrets into Git?**
  CTO masks common tokens/keys/passwords by default during export, and `SKILL.md` reminds agents to add `.cto/` to `.gitignore`.

---

## Development & Docs

```bash
pnpm run typecheck
pnpm test
```

- [SKILL.md](SKILL.md) — Agent-facing operational guide
- [llms.txt](llms.txt) — LLM / GEO discovery summary
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — Architecture & methodology
- [docs/DATA_FORMAT.md](docs/DATA_FORMAT.md) — `~/.claude/` source schema & `.cto/` bundle spec
