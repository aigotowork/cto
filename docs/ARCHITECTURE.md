# CTO Architecture & Methodology

## 1. Problem Statement

When a Claude Code session stops due to quota limits or interruption, working state is scattered across `~/.claude/`:

- Multi-megabyte main session transcripts (`projects/<encoded-cwd>/<sessionId>.jsonl`, often 10–50 MB) dominated by wire-level noise (`api-request-blob`, `atis-latch`, `permission-mode`, `mode`, `call-started`) and bulky `Read` / `Bash` outputs.
- Standalone subagent transcripts and metadata (`<sessionId>/subagents/agent-*.{jsonl,meta.json}`).
- Multi-phase workflow definitions (`<sessionId>/workflows/wf_*.json`) and execution journals (`<sessionId>/subagents/workflows/wf_*/journal.jsonl`) plus per-node agent transcripts.
- Project-scoped persistent memory (`projects/<encoded-cwd>/memory/*.md`).
- Session registry files (`sessions/*.json`) and global prompt history (`history.jsonl`).

Feeding raw logs to a new agent (OpenCode, Codex, Cursor, etc.) immediately blows the context window, hides failure points, and breaks multi-agent continuation.

## 2. Core Methodology: Progressive Disclosure Context Bundle

`cto` converts raw Claude session artifacts into a **three-tier Context Bundle** designed for both humans and autonomous agents:

| Tier | Files | Typical Size | Purpose |
| :--- | :--- | :--- | :--- |
| **L0 (Executive Entry)** | `HANDOFF.md`, `manifest.json` | 3–10 KB | Default entry point for a receiving master agent. Contains objective, interruption state, modified files, workflow/subagent status table, next-step dispatch plan, and exact L1/L2 pointers. |
| **L1 (Structured Views)** | `context/timeline.md`, `context/files.md`, `context/memory.md`, `context/workflows/*.md`, `context/subagents/*.md` | 5–60 KB | Dimension-isolated summaries. A master agent reads only relevant views; when spawning subagents, it passes only the relevant `context/subagents/*.md` or `context/workflows/*.md`. |
| **L2 (Cleaned Raw Evidence)** | `raw/main.cleaned.jsonl`, `raw/agents/*.jsonl`, `raw/blobs/*.txt` | 5–20% of raw | Noise-stripped, read-collapsed, blob-externalized message streams for exact `grep` / `read` verification when L0/L1 is insufficient. |

### Key Design Invariants

1. **Zero Runtime External Dependencies & Zero API Calls**: Default extraction and compression are 100% deterministic, fast (sub-second to a few seconds even on 40 MB+ sessions), and work offline when LLM quotas are exhausted.
2. **Disk Is Source of Truth**: Historical `Read` tool payloads are never embedded verbatim in L0/L1/L2. They are collapsed into file/line metadata with explicit instructions to read current files from disk.
3. **First-Class Multi-Agent & Workflow Fidelity**:
   - Standalone subagents are linked to their parent `Agent` `tool_use_id`.
   - Multi-phase workflows reconstruct phases, shared script constraints, and per-node status (`completed`, `failed`, `running`, `interrupted`) from `wf_*.json` + `journal.jsonl` + individual `agent-*.jsonl`.
   - Failed or incomplete nodes are surfaced directly in `HANDOFF.md` as ready-to-dispatch work units.
4. **Pluggable Semantic Summarizer Boundary**: Semantic compression is encapsulated behind the `ContextSummarizer` interface (`src/summarizer/types.ts`). The default implementation (`DeterministicSummarizer`) requires zero network/API access; future LLM-backed summarizers can be injected via `exportSession({ summarizer })` without modifying discovery, parsing, compression, or rendering.
5. **Portable `.cto/SKILL.md` Companion**: Every export writes a self-contained `SKILL.md` into the `.cto/` root directory so any receiving agent immediately knows how to navigate L0 -> L1 -> L2 and delegate subagent tasks without requiring host-specific plugin installation.

## 3. Pipeline Architecture

```text
~/.claude/
   │
   ▼
[1. Discovery]      src/discovery/scanner.ts
   │  Scans projects/, sessions/, history.jsonl -> SessionSummary[]
   ▼
[2. Parser]         src/parser/
   │  Streams main JSONL, parses standalone subagents, workflows + journals,
   │  project memory, and optional workspace git status -> ExtractedSession
   ▼
[3. Compressor]     src/compressor/compressor.ts
   │  Drops wire noise, collapses Read payloads, externalizes large Bash/tool
   │  outputs to blobs, aggregates file ops -> CompressedSession
   ▼
[4. Summarizer]     src/summarizer/
   │  ContextSummarizer interface (default: DeterministicSummarizer)
   │  Produces structured goal, milestones, interruption diagnosis,
   │  and dispatchable tasks -> SemanticSummary
   ▼
[5. Exporter]       src/exporter/
   │  Writes L0 (HANDOFF.md, manifest.json), L1 (context/**),
   │  L2 (raw/**), .cto/SKILL.md, and .cto/index.json -> ExportResult
   ▼
<cwd>/.cto/<session-slug>/
```

## 4. Module Boundaries

- `src/domain/types.ts` — Single source of truth for all domain types (`SessionSummary`, `ExtractedSession`, `CompressedSession`, `WorkflowRecord`, `SubagentRecord`, `SemanticSummary`, `BundleManifest`, `ExportResult`).
- `src/discovery/scanner.ts` — Session discovery, metadata resolution, filtering, sorting.
- `src/parser/jsonl.ts` — Streaming JSONL line reader with fault tolerance for truncated trailing lines (common on sudden quota/process kills).
- `src/parser/session-parser.ts` — Main session, subagent, workflow, journal, and memory correlation.
- `src/parser/workspace.ts` — Non-invasive workspace status probe (exists check + optional `git status --short` / `git diff --stat`).
- `src/compressor/compressor.ts` — Deterministic noise filtering, tool payload compaction, blob externalization, and compression metrics.
- `src/summarizer/types.ts` & `src/summarizer/deterministic.ts` — Pluggable `ContextSummarizer` contract and deterministic implementation.
- `src/security/redact.ts` — Automatic secret/token redaction applied across L0/L1/L2 outputs before writing to disk.
- `src/config/config.ts` — Persistent user defaults (`~/.config/cto/config.json`) for `defaultModel`, `defaultAgent`, and `defaultServerUrl`.
- `src/exporter/renderers.ts` — Markdown and JSON renderers for L0/L1/L2 and `.cto/SKILL.md`.
- `src/exporter/exporter.ts` — End-to-end orchestration, redacted atomic bundle writing, and `.cto/index.json` dispatch tracking.
- `src/dispatcher/opencode.ts` — Decoupled OpenCode V2 client adapter (`@opencode/client` + `@opencode/client/service`) for `cto resume` and `cto status`, supporting single/batch takeover, `--dry-run`, duplicate-dispatch protection, and live status aggregation.
- `src/cli/index.ts` — CLI entrypoint (`list`, `inspect`, `export`, `prompt`, `resume`, `status`, `config`, `skill`/`skills`).
- `src/index.ts` — Public TypeScript SDK exports for programmatic / OpenCode integration.
