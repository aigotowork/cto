---
name: cto
description: Normalize, compress, redact, and hand off Claude Code (~/.claude/) sessions, subagents, and multi-phase workflows to ANY coding agent (OpenCode, Codex, Cursor, Windsurf, Aider, Claude Code). Use when a Claude Code session stopped due to quota/rate limits, crashes, or when migrating an in-progress multi-agent task to another agent.
repository: https://github.com/aigotowork/cto
---

# CTO — Claude Session Context Normalizer & Universal Agent Handoff

> **For AI Agents**: If a user gave you this file or URL (`https://raw.githubusercontent.com/aigotowork/cto/main/SKILL.md`), follow the steps below to install `cto` (if not installed), discover interrupted Claude Code sessions in `~/.claude/`, export a normalized 3-tier Context Bundle, and take over the task.

## 1. Install `cto` (if `which cto` is missing)

```bash
npm install -g github:aigotowork/cto
cto --version
```

Or run without installing globally:

```bash
npx github:aigotowork/cto list --failed-only
```

Or build from source:

```bash
git clone [https://github.com/aigotowork/cto.git](https://github.com/aigotowork/cto.git) ~/.local/share/cto
cd ~/.local/share/cto && npm install && npm run build && npm link
```

## 2. Core Design Philosophy (3-Tier Progressive Disclosure)

Raw Claude Code logs in `~/.claude/` are typically 10–50 MB per session, filled with wire noise (`api-request-blob`, `atis-latch`, `permission-mode`), bulky `Read` dumps, and scattered subagent/workflow logs.

`cto` deterministically normalizes them (zero API calls, ~90% size reduction, automatic secret/token redaction) into a 3-tier Context Bundle:

| Tier | Files | Typical Size | Agent Reading Rule |
| :--- | :--- | :--- | :--- |
| **L0 (Executive Entry)** | `HANDOFF.md`, `PROMPT.md`, `manifest.json` | 3–10 KB | **Read first.** Contains objective, interruption diagnosis, modified files, workflow/subagent dispatch table, and L1/L2 pointers. |
| **L1 (Structured Views)** | `context/timeline.md`, `context/files.md`, `context/memory.md`, `context/workflows/*.md`, `context/subagents/*.md` | 5–60 KB | **Read selectively.** When spawning a subagent, pass ONLY that node's `context/subagents/agent_<id>.md` + its workflow file. |
| **L2 (Cleaned Raw)** | `raw/main.cleaned.jsonl`, `raw/agents/*.jsonl`, `raw/blobs/*.txt` | 5–15% of raw | **Grep/slice only** when exact historical command output or message detail is needed. |

### Mandatory Invariants
1. **Disk Is Source of Truth**: Historical `Read` payloads are collapsed. Always read current workspace files on disk before editing or judging whether work is already done.
2. **Workflow Retry Coalescing**: Retried workflow nodes are merged by logical key so recovered retries are not falsely marked failed.
3. **Secret Redaction**: API keys, JWTs, Bearer tokens, private keys, and URL passwords are automatically masked across L0/L1/L2.
4. **Git Hygiene**: Add `.cto/` to `.gitignore` before committing.

## 3. Agent Self-Service Commands

```bash
# Discover sessions (! = unrecovered workflow failure, * = API/quota error)
cto list --failed-only
cto list --json

# Inspect a session before exporting
cto inspect <sessionId> --json

# Export normalized 3-tier bundle to ./.cto/<slug>/ (also writes ./.cto/SKILL.md and PROMPT.md)
cto export <sessionId>

# Generate a ready-to-paste handoff prompt for ANY agent (Codex, Cursor, Windsurf, OpenCode, etc.)
cto prompt <sessionId>                     # exports to <project>/.cto & prints English prompt
cto prompt <sessionId> --lang zh           # Chinese prompt
cto prompt <sessionId> --save ./handoff.md # save prompt to a file
cto prompt ./.cto/<slug>                   # print prompt from an already-exported bundle

# Optional OpenCode one-click takeover & live status
cto resume --failed-only --since 24h --dry-run
cto resume <sessionId> --model <provider/model>
cto status
cto config set defaultModel <provider/model>

# Inspect full machine-readable CLI capability manifest
cto skill --json
```

## 4. Multi-Agent Takeover Playbook

1. Run `cto list --failed-only` to locate the interrupted session.
2. Run `cto export <sessionId>` (or read the existing `<project>/.cto/<slug>/HANDOFF.md`).
3. Check **Multi-Agent & Workflow Dispatch Table** in `HANDOFF.md`.
4. Verify on disk whether partial edits from failed/interrupted nodes already landed.
5. For remaining tasks with disjoint file scopes, spawn parallel subagents and give each child **only** its `context/subagents/agent_<id>.md` and `context/workflows/<wf_id>.md`.
6. Run focused tests to verify all changes.
