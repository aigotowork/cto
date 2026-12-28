# Claude Data Directory & CTO Bundle Format

## 1. Source Schema (`~/.claude/`)

Observed against Claude Code CLI data layouts:

### 1.1 Directory Layout

```text
~/.claude/
├── history.jsonl                         # Global prompt history with sessionId, project, timestamp
├── sessions/<pid>.json                   # Active/recent session metadata (sessionId, cwd, name, status)
└── projects/<encoded-project-path>/
    ├── memory/*.md                       # Project-scoped memory files
    ├── <sessionId>.jsonl                 # Main session event stream
    └── <sessionId>/
        ├── subagents/
        │   ├── agent-<id>.jsonl          # Standalone subagent transcript
        │   ├── agent-<id>.meta.json      # { agentType, description, toolUseId, finished, ... }
        │   └── workflows/
        │       └── wf_<id>/
        │           ├── journal.jsonl     # { type: launched | started | result | failed, agentId, label, phase, result }
        │           ├── agent-<id>.jsonl  # Workflow node transcript
        │           └── agent-<id>.meta.json
        ├── workflows/
        │   └── wf_<id>.json              # { runId, workflowName, status, script, phases, summary, result, ... }
        └── tool-results/<id>.txt         # Persisted large tool outputs referenced via <persisted-output>
```

### 1.2 Record Classification in Main & Subagent JSONL

- **Kept Semantic Records**:
  - `user` — User prompts (`message.content` as string or text blocks) and `tool_result` blocks.
  - `assistant` — Assistant `text` blocks and `tool_use` blocks (`thinking` blocks with empty text/opaque signatures are stripped).
  - `ai-title` — Latest auto-generated session title.
  - `attachment` — Environment snapshot (`workingDirectory`, `isGitRepo`, `platform`).
  - `system` — Only non-empty error/hook failure notices; routine `stop_hook_summary` with no errors is dropped.
- **Dropped Wire/Runtime Noise**:
  - `api-request`, `api-request-route`, `api-request-blob`, `api-request-shape`, `mode`, `permission-mode`, `atis-latch`, `call-started`, `cost-state`, `queue-operation`, `tools-used`, `file-history-snapshot`, `file-history-delta`, `last-prompt`.

## 2. Output Schema (`<output-root>/.cto/`)

Default `<output-root>` is `<cwd>/.cto`.

```text
.cto/
├── SKILL.md                              # Universal agent instructions for reading & resuming bundles
├── index.json                            # Registry of all exported bundles in this .cto directory
└── <project>-<short-sid>/
    ├── HANDOFF.md                        # [L0] Master agent executive brief & dispatch table
    ├── PROMPT.md                         # [L0] Ready-to-paste handoff prompt for any agent
    ├── manifest.json                     # [L0] Structured metadata & artifact index (schemaVersion: "1.0")
    ├── context/
    │   ├── timeline.md                   # [L1] Chronological user turns, assistant outcomes, key errors
    │   ├── files.md                      # [L1] Aggregated modified & read files across main + subagents
    │   ├── memory.md                     # [L1] Consolidated project memory (if any)
    │   ├── workflows/
    │   │   └── <wf_id>.md                # [L1] Workflow phases, constraints, per-node results & failures
    │   └── subagents/
    │       └── agent_<id>.md             # [L1] Subagent brief, file changes, commands, final/interrupted state
    └── raw/                              # [L2] Omitted if --no-raw is set
        ├── main.cleaned.jsonl            # Cleaned & read-collapsed main message stream
        ├── agents/
        │   └── agent_<id>.jsonl          # Cleaned subagent message stream
        └── blobs/
            └── <id>.txt                  # Externalized large tool outputs (> threshold)
```

## 3. Known Edge Cases & Future Improvements

- **Truncated JSONL lines**: If Claude is killed mid-write, the last line may be invalid JSON. `cto` counts and skips malformed lines without crashing, recording the count in `manifest.json`.
- **Non-Git Workspaces**: Workspaces without `.git` report `isGitRepo: false` gracefully instead of failing.
- **Large Persisted Tool Results**: `<persisted-output>` files in `~/.claude/.../tool-results/` can exceed 15 MB. `cto` preserves their reference path and preview rather than copying multi-megabyte files into the bundle.
- **Future Enhancements**:
  - Optional OpenAI/Anthropic/local LLM adapter implementing `ContextSummarizer`.
  - Direct OpenCode session import plugin reading `manifest.json`.
  - Diff generation between Claude's `file-history` snapshots and current disk files.
