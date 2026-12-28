import { dirname, join } from "node:path";
import type {
  BundleManifest,
  CompressedSession,
  SemanticSummary,
  SubagentRecord,
  WorkflowRecord,
} from "../domain/types.js";

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function escapeCell(text: string): string {
  return text.replace(/\|/g, "\\|").replace(/\r?\n/g, " ").trim();
}

function clip(text: string, maxLen: number): string {
  const t = text.trim();
  if (t.length <= maxLen) return t;
  return t.slice(0, maxLen - 1) + "…";
}

export function renderHandoffMarkdown(
  compressed: CompressedSession,
  summary: SemanticSummary,
  manifest: BundleManifest
): string {
  const { extracted, stats } = compressed;
  const modifiedFiles = extracted.files.filter((f) => f.edits > 0 || f.writes > 0);
  const lines: string[] = [];

  lines.push(`# Session Handoff: ${extracted.summary.title}`);
  lines.push("");
  lines.push("> **Protocol**: Read this file first (L0). Disk files in the target workspace are the source of truth—never trust historical `Read` summaries over current files. Drill into `context/` (L1) or `raw/` (L2) only as needed.");
  lines.push("");

  let sec = 0;
  const heading = (title: string): string => `## ${++sec}. ${title}`;

  lines.push(heading("Metadata"));
  lines.push("");
  lines.push(`- **Session ID**: \`${extracted.summary.sessionId}\``);
  lines.push(`- **Workspace**: \`${extracted.workspace.path}\` (${extracted.workspace.exists ? "exists" : "missing"}${extracted.workspace.isGitRepo ? `, git branch \`${extracted.workspace.gitBranch ?? "unknown"}\`` : ", not a git repo"})`);
  lines.push(`- **Last Activity**: ${extracted.summary.updatedAt}`);
  lines.push(`- **Scope**: ${extracted.turns.length} user turn(s), ${modifiedFiles.length} modified file(s), ${extracted.workflows.length} workflow(s), ${extracted.subagents.length} subagent(s)`);
  lines.push(`- **Compression**: ${formatBytes(stats.rawTotalBytes)} raw -> ${formatBytes(stats.cleanedEventsBytes)} cleaned (${(stats.reductionRatio * 100).toFixed(1)}% reduced, ${stats.droppedNoiseRecords} noise records dropped, ${stats.collapsedReadCount} reads collapsed)`);
  lines.push("");

  lines.push(heading("Objective & Interruption State"));
  lines.push("");
  lines.push(`- **Primary Objective**: ${summary.objective}`);
  lines.push(`- **Current State**: ${summary.currentState}`);
  lines.push(`- **Interruption Diagnosis**: ${summary.interruptionDiagnosis}`);
  lines.push("");

  if (summary.keyDecisions.length > 0) {
    lines.push(heading("Key Constraints & Decisions"));
    lines.push("");
    for (const d of summary.keyDecisions) {
      lines.push(`- ${d}`);
    }
    lines.push("");
  }

  lines.push(heading("Multi-Agent & Workflow Dispatch Table"));
  lines.push("");
  if (summary.dispatchableTasks.length > 0) {
    lines.push("The following tasks were **failed, interrupted, or incomplete** when Claude stopped. As the master agent, verify their disk state and dispatch subagents in parallel for disjoint file scopes:");
    lines.push("");
    lines.push("| Status | Task | Context File | Touched Files | Reason |");
    lines.push("| :--- | :--- | :--- | :--- | :--- |");
    for (const task of summary.dispatchableTasks) {
      const filesCell = task.touchedFiles.length > 0 ? task.touchedFiles.slice(0, 3).map((f) => `\`${f}\``).join(", ") : "—";
      lines.push(
        `| **${task.status}** | ${escapeCell(task.title)} | \`${task.contextPath}\` | ${escapeCell(filesCell)} | ${escapeCell(clip(task.reason, 120))} |`
      );
    }
    lines.push("");
  } else if (extracted.workflows.length > 0 || extracted.subagents.length > 0) {
    lines.push("All recorded workflows and subagents completed without recorded failures. See L1 links below if you need their outputs.");
    lines.push("");
  } else {
    lines.push("No subagents or multi-phase workflows were launched in this session.");
    lines.push("");
  }

  if (extracted.workflows.length > 0) {
    lines.push("### Workflows Overview");
    lines.push("");
    lines.push("| Workflow | Status | Completed / Total Nodes | L1 Detail |");
    lines.push("| :--- | :--- | :--- | :--- |");
    for (const wf of extracted.workflows) {
      const done = wf.nodes.filter((n) => n.status === "completed").length;
      lines.push(
        `| \`${wf.workflowName}\` (${wf.runId}) | **${wf.status}** | ${done}/${wf.nodes.length} | \`context/workflows/${wf.runId}.md\` |`
      );
    }
    lines.push("");
  }

  lines.push(heading("Modified Files (Top 20)"));
  lines.push("");
  if (modifiedFiles.length > 0) {
    lines.push("| File | Edits | Writes | Touched By |");
    lines.push("| :--- | ---: | ---: | :--- |");
    for (const f of modifiedFiles.slice(0, 20)) {
      lines.push(`| \`${escapeCell(f.path)}\` | ${f.edits} | ${f.writes} | ${escapeCell(f.touchedBy.slice(0, 3).join(", "))} |`);
    }
    if (modifiedFiles.length > 20) {
      lines.push("");
      lines.push(`_${modifiedFiles.length - 20} more modified files in \`context/files.md\`._`);
    }
  } else {
    lines.push("No file edits or writes were recorded via `Edit`/`Write` tools.");
  }
  lines.push("");

  if (extracted.workspace.isGitRepo && extracted.workspace.gitStatusShort) {
    lines.push("### Current Workspace `git status --short`");
    lines.push("");
    lines.push("```text");
    lines.push(clip(extracted.workspace.gitStatusShort, 1500));
    lines.push("```");
    lines.push("");
  }

  lines.push(heading("Recommended Next Steps"));
  lines.push("");
  summary.nextSteps.forEach((step, idx) => {
    lines.push(`${idx + 1}. ${step}`);
  });
  lines.push("");

  lines.push(heading("Progressive Drill-Down Index"));
  lines.push("");
  lines.push("- **L0 Manifest**: `manifest.json`");
  lines.push("- **L1 Timeline**: `context/timeline.md`");
  lines.push("- **L1 File Matrix**: `context/files.md`");
  if (manifest.files.memory) {
    lines.push("- **L1 Project Memory**: `context/memory.md`");
  }
  if (manifest.files.workflows.length > 0) {
    lines.push(`- **L1 Workflows (${manifest.files.workflows.length})**: ${manifest.files.workflows.map((w) => `\`${w.path}\``).join(", ")}`);
  }
  if (manifest.files.subagents.length > 0) {
    lines.push(`- **L1 Subagents (${manifest.files.subagents.length})**: see \`context/subagents/\` (indexed in \`manifest.json\`)`);
  }
  if (manifest.files.rawMain) {
    lines.push(`- **L2 Cleaned Stream**: \`${manifest.files.rawMain}\` (grep/read for exact turns)`);
  }
  if (manifest.files.blobsDir) {
    lines.push(`- **L2 Externalized Tool Blobs**: \`${manifest.files.blobsDir}/\``);
  }
  lines.push("");

  return lines.join("\n");
}

export function renderTimelineMarkdown(compressed: CompressedSession, summary: SemanticSummary): string {
  const { turns } = compressed.extracted;
  const lines: string[] = [];
  lines.push(`# Session Timeline (${turns.length} Turns)`);
  lines.push("");

  for (const turn of turns) {
    const stage = summary.stages.find((s) => s.stage === turn.index);
    lines.push(`## Turn ${turn.index}${turn.timestamp ? ` (${turn.timestamp})` : ""}`);
    lines.push("");
    lines.push("**User Prompt**:");
    lines.push("");
    lines.push(clip(turn.userPrompt, 1200));
    lines.push("");

    if (turn.toolCalls.length > 0) {
      const counts = new Map<string, number>();
      for (const tc of turn.toolCalls) counts.set(tc.name, (counts.get(tc.name) ?? 0) + 1);
      const summaryStr = [...counts.entries()].map(([k, v]) => `${k}×${v}`).join(", ");
      lines.push(`- **Tools (${turn.toolCalls.length})**: ${summaryStr}`);
    }
    if (stage && stage.keyFiles.length > 0) {
      lines.push(`- **Modified Files**: ${stage.keyFiles.map((f) => `\`${f}\``).join(", ")}`);
    }
    if (turn.errors.length > 0) {
      lines.push(`- **Errors (${turn.errors.length})**:`);
      for (const err of turn.errors.slice(0, 5)) {
        lines.push(`  - ${clip(err, 240)}`);
      }
    }
    if (turn.assistantTexts.length > 0) {
      const finalMsg = turn.assistantTexts[turn.assistantTexts.length - 1]!;
      lines.push("");
      lines.push("**Assistant Outcome**:");
      lines.push("");
      lines.push(clip(finalMsg, 1200));
    }
    lines.push("");
  }
  return lines.join("\n");
}

export function renderFilesMarkdown(compressed: CompressedSession): string {
  const { files, commands } = compressed.extracted;
  const modified = files.filter((f) => f.edits > 0 || f.writes > 0);
  const readOnly = files.filter((f) => f.edits === 0 && f.writes === 0);
  const lines: string[] = [];

  lines.push("# Files & Commands Summary");
  lines.push("");
  lines.push(`## Modified Files (${modified.length})`);
  lines.push("");
  if (modified.length > 0) {
    lines.push("| File | Edits | Writes | Reads | Touched By |");
    lines.push("| :--- | ---: | ---: | ---: | :--- |");
    for (const f of modified) {
      lines.push(
        `| \`${escapeCell(f.path)}\` | ${f.edits} | ${f.writes} | ${f.reads} | ${escapeCell(f.touchedBy.join(", "))} |`
      );
    }
  } else {
    lines.push("_None._");
  }
  lines.push("");

  lines.push(`## Read-Only Files (${readOnly.length})`);
  lines.push("");
  if (readOnly.length > 0) {
    lines.push("| File | Reads | Actors |");
    lines.push("| :--- | ---: | :--- |");
    for (const f of readOnly.slice(0, 100)) {
      lines.push(`| \`${escapeCell(f.path)}\` | ${f.reads} | ${escapeCell(f.touchedBy.join(", "))} |`);
    }
    if (readOnly.length > 100) {
      lines.push("");
      lines.push(`_${readOnly.length - 100} additional read-only files omitted._`);
    }
  } else {
    lines.push("_None._");
  }
  lines.push("");

  const failedCmds = commands.filter((c) => c.isError);
  lines.push(`## Failed Shell Commands (${failedCmds.length} of ${commands.length} total)`);
  lines.push("");
  if (failedCmds.length > 0) {
    for (const c of failedCmds.slice(-20)) {
      lines.push(`- \`${clip(c.command.replace(/\s+/g, " "), 160)}\` (${c.actor})`);
      lines.push(`  - Output: ${clip(c.outputPreview.replace(/\s+/g, " "), 260)}${c.blobId ? ` (full: \`raw/blobs/${c.blobId}.txt\`)` : ""}`);
    }
  } else {
    lines.push("_No failed Bash commands recorded in main stream._");
  }
  lines.push("");
  return lines.join("\n");
}

export function renderMemoryMarkdown(compressed: CompressedSession): string {
  const lines: string[] = [];
  lines.push("# Project Memory");
  lines.push("");
  for (const m of compressed.extracted.memories) {
    lines.push(`## ${m.filename}`);
    lines.push("");
    lines.push(m.content);
    lines.push("");
  }
  return lines.join("\n");
}

export function renderWorkflowMarkdown(wf: WorkflowRecord): string {
  const lines: string[] = [];
  lines.push(`# Workflow: ${wf.workflowName} (\`${wf.runId}\`)`);
  lines.push("");
  lines.push(`- **Status**: **${wf.status}**`);
  if (wf.description) lines.push(`- **Description**: ${wf.description}`);
  if (wf.timestamp) lines.push(`- **Timestamp**: ${wf.timestamp}`);
  if (wf.durationMs !== undefined) lines.push(`- **Duration**: ${(wf.durationMs / 1000).toFixed(1)}s`);
  if (wf.defaultModel) lines.push(`- **Default Model**: \`${wf.defaultModel}\``);
  lines.push(`- **Journal Events**: ${wf.journalEventsCount}`);
  lines.push("");

  if (wf.phases.length > 0) {
    lines.push("## Phases");
    lines.push("");
    wf.phases.forEach((p, idx) => {
      lines.push(`${idx + 1}. **${p.title}**${p.detail ? ` — ${p.detail}` : ""}`);
    });
    lines.push("");
  }

  lines.push(`## Nodes (${wf.nodes.length})`);
  lines.push("");
  if (wf.nodes.length > 0) {
    lines.push("| Phase | Label | Agent ID | Status | Modified Files | Detail |");
    lines.push("| :--- | :--- | :--- | :--- | :--- | :--- |");
    for (const node of wf.nodes) {
      const mods = node.subagent?.modifiedFiles.slice(0, 3).map((f) => `\`${f}\``).join(", ") || "—";
      const detailLink = node.subagent ? `\`context/subagents/agent_${node.agentId}.md\`` : "—";
      lines.push(
        `| ${escapeCell(node.phase)} | ${escapeCell(node.label)} | \`${node.agentId}\` | **${node.status}** | ${escapeCell(mods)} | ${detailLink} |`
      );
    }
    lines.push("");
  }

  const withResults = wf.nodes.filter((n) => n.structuredResult !== undefined);
  if (withResults.length > 0) {
    lines.push("## Completed Node Structured Results");
    lines.push("");
    for (const node of withResults) {
      lines.push(`### ${node.phase} / ${node.label} (\`${node.agentId}\`)`);
      lines.push("");
      lines.push("```json");
      lines.push(clip(JSON.stringify(node.structuredResult, null, 2), 1600));
      lines.push("```");
      lines.push("");
    }
  }

  if (wf.scriptPreview) {
    lines.push("## Workflow Script & Shared Constraints (Preview)");
    lines.push("");
    lines.push("```ts");
    lines.push(wf.scriptPreview);
    lines.push("```");
    lines.push("");
  }
  return lines.join("\n");
}

export function renderSubagentMarkdown(sub: SubagentRecord, hasRaw: boolean): string {
  const lines: string[] = [];
  lines.push(`# Subagent: ${sub.label} (\`${sub.agentId}\`)`);
  lines.push("");
  lines.push(`- **Source**: ${sub.source}${sub.workflowRunId ? ` (workflow \`${sub.workflowRunId}\`, phase \`${sub.workflowPhase ?? "Default"}\`)` : ""}`);
  lines.push(`- **Status**: **${sub.status}**`);
  lines.push(`- **Agent Type**: \`${sub.agentType}\``);
  if (sub.toolUseId) lines.push(`- **Parent ToolUse ID**: \`${sub.toolUseId}\``);
  if (sub.model) lines.push(`- **Model**: \`${sub.model}\``);
  if (hasRaw) lines.push(`- **L2 Raw Stream**: \`raw/agents/agent_${sub.agentId}.jsonl\``);
  lines.push("");

  lines.push("## Assigned Task Prompt");
  lines.push("");
  lines.push(clip(sub.prompt || "(no initial prompt captured)", 3000));
  lines.push("");

  if (sub.modifiedFiles.length > 0) {
    lines.push(`## Modified Files (${sub.modifiedFiles.length})`);
    lines.push("");
    for (const f of sub.modifiedFiles) lines.push(`- \`${f}\``);
    lines.push("");
  }

  if (sub.errors.length > 0) {
    lines.push(`## Errors (${sub.errors.length})`);
    lines.push("");
    for (const e of sub.errors.slice(-10)) lines.push(`- ${clip(e, 300)}`);
    lines.push("");
  }

  if (sub.commands.length > 0) {
    const failed = sub.commands.filter((c) => c.isError);
    lines.push(`## Commands (${sub.commands.length} total, ${failed.length} failed)`);
    lines.push("");
    for (const c of sub.commands.slice(-10)) {
      lines.push(`- [${c.isError ? "ERR" : "OK"}] \`${clip(c.command.replace(/\s+/g, " "), 140)}\`${c.blobId ? ` -> \`raw/blobs/${c.blobId}.txt\`` : ""}`);
    }
    lines.push("");
  }

  if (sub.structuredResult !== undefined) {
    lines.push("## Structured Result");
    lines.push("");
    lines.push("```json");
    lines.push(clip(JSON.stringify(sub.structuredResult, null, 2), 2000));
    lines.push("```");
    lines.push("");
  }

  if (sub.finalResponse) {
    lines.push("## Final Assistant Response");
    lines.push("");
    lines.push(clip(sub.finalResponse, 2500));
    lines.push("");
  }
  return lines.join("\n");
}

export function renderCtoSkillMarkdown(): string {
  return `---
name: cto-handoff-reader
description: Read and resume a Claude Code session exported into .cto/ by the cto CLI. Use when taking over an interrupted Claude session, workflow, or multi-agent task.
---

# CTO Handoff Bundle Protocol

This directory (\`.cto/\`) contains compressed, three-tier Context Bundles exported from Claude Code (\`~/.claude/\`).

## Reading Order (Progressive Disclosure)

1. **Start at L0**: Read \`<bundle>/HANDOFF.md\` first (and \`<bundle>/manifest.json\` if you need structured paths or counts). Never load \`raw/\` upfront.
2. **Verify Disk Truth**: Historical \`Read\` tool outputs were intentionally collapsed. Always read current files on disk in the target workspace before editing or judging whether a task is already done.
3. **Drill into L1 selectively**:
   - \`context/timeline.md\` — chronological user turns and assistant conclusions.
   - \`context/files.md\` — aggregated modified/read files and failed shell commands.
   - \`context/memory.md\` — project-level rules and hard constraints.
   - \`context/workflows/<wf_id>.md\` — multi-phase workflow specs, shared constraints, and per-node status.
   - \`context/subagents/agent_<id>.md\` — individual subagent prompt, modified files, errors, and final output.
4. **Use L2 only for exact verification**: Grep or read slices of \`raw/main.cleaned.jsonl\`, \`raw/agents/agent_<id>.jsonl\`, or \`raw/blobs/*.txt\` when L0/L1 lacks a specific detail.

## Multi-Agent Continuation Rules

- Check **Multi-Agent & Workflow Dispatch Table** in \`HANDOFF.md\`.
- For each \`failed\`, \`interrupted\`, or \`running\` workflow node or subagent:
  1. Confirm on disk whether partial edits already landed.
  2. If work remains and file scopes are disjoint, spawn parallel subagents.
  3. Give each subagent ONLY its own \`context/subagents/agent_<id>.md\` (plus \`context/workflows/<wf_id>.md\` for shared workflow constraints) so child contexts stay small and focused.
- Respect all constraints in \`context/memory.md\` and **Key Constraints & Decisions** of \`HANDOFF.md\`.
- **Security hygiene**: Add \`.cto/\` to the project's \`.gitignore\` before committing so handoff bundles are not tracked in source control.`;
}

export function renderHandoffPrompt(
  bundleDir: string,
  manifest: BundleManifest,
  options?: { extraInstruction?: string; lang?: "en" | "zh" }
): string {
  const lang = options?.lang ?? "en";
  const pending = manifest.metrics.workflowNodesFailedOrIncomplete;
  const handoffFile = join(bundleDir, "HANDOFF.md");
  const skillFile = manifest.files.skill ? join(dirname(bundleDir), "SKILL.md") : null;
  const contextDir = join(bundleDir, "context");
  const rawDir = join(bundleDir, "raw");
  const extra = options?.extraInstruction?.trim();

  if (lang === "zh") {
    const lines = [
      `请接管项目 \`${manifest.session.projectPath}\` 中被中断的 Claude Code 会话（${manifest.session.title}，ID: ${manifest.session.shortId}）。`,
      skillFile
        ? `1. 先读取 \`${skillFile}\`（交接协议）和 \`${handoffFile}\`（L0 摘要）。`
        : `1. 先读取 \`${handoffFile}\`（L0 摘要）。`,
      `2. 以当前工作区磁盘代码为唯一事实源，切勿盲信历史 Read 摘要；仅在需要细节时按需读取 \`${contextDir}/\`（L1）或检索 \`${rawDir}/\`（L2）。`,
      pending > 0
        ? `3. \`HANDOFF.md\` 中记录了 ${pending} 个失败或未完成的 workflow/子任务节点。请先核对磁盘现状，对文件范围互不冲突的剩余任务可并发分派子 Agent 推进，每个子 Agent 仅传入对应的 \`context/subagents/agent_*.md\` 与 workflow 约束。`
        : `3. 核对 \`HANDOFF.md\` 中的中断诊断与下一步建议，完成后运行聚焦测试验证。`,
    ];
    if (extra) lines.push("", `补充指示：${extra}`);
    return lines.join("\n");
  }

  const pendingNote =
    pending > 0
      ? `There are ${pending} failed/interrupted workflow node(s) listed in HANDOFF.md's Dispatch Table—verify disk state first, then dispatch subagents in parallel for disjoint file scopes (giving each child only its own context/subagents/agent_*.md and workflow constraints).`
      : `Review the interruption diagnosis and recommended next steps in HANDOFF.md, verify disk state, and continue the remaining work with focused tests.`;

  const skillStep = skillFile
    ? `1. Read \`${skillFile}\` (handoff protocol) and \`${handoffFile}\` (L0 executive summary) first.`
    : `1. Read \`${handoffFile}\` (L0 executive summary) first.`;

  const lines = [
    `Please take over the interrupted Claude Code session for project \`${manifest.session.projectPath}\` (${manifest.session.title}, ID: ${manifest.session.shortId}).`,
    skillStep,
    `2. Treat current files on disk as the source of truth; drill into \`${contextDir}/\` (L1) or grep \`${rawDir}/\` (L2) only when exact detail is needed.`,
    `3. ${pendingNote}`,
  ];
  if (extra) lines.push("", `Additional instruction: ${extra}`);
  return lines.join("\n");
}

export function renderAgentSkillGuide(): string {
  return `---
name: cto
description: Normalize, compress, redact, and hand off Claude Code (~/.claude/) sessions, subagents, and multi-phase workflows to ANY coding agent (OpenCode, Codex, Cursor, Windsurf, Aider, Claude Code).
repository: https://github.com/aigotowork/cto
---

# CTO — Claude Session Context Normalizer & Universal Agent Handoff

## Design Philosophy

When Claude Code stops mid-task (API quota 403/429, rate limit, crash, or tool switch), raw state in \`~/.claude/\` is 10–50 MB of wire noise, huge \`Read\` dumps, scattered subagent transcripts, and multi-phase workflow journals.

**CTO normalizes \`~/.claude/\` into a deterministic, secret-redacted, 3-tier Progressive Disclosure Context Bundle (zero API calls required):**

| Tier | Files | Typical Size | When to Read |
| :--- | :--- | :--- | :--- |
| **L0 (Executive Entry)** | \`HANDOFF.md\`, \`PROMPT.md\`, \`manifest.json\` | 3–10 KB | **Always read first.** Objective, interruption diagnosis, modified files, workflow/subagent dispatch table, and pointers. |
| **L1 (Structured Views)** | \`context/timeline.md\`, \`context/files.md\`, \`context/memory.md\`, \`context/workflows/*.md\`, \`context/subagents/*.md\` | 5–60 KB | **Read selectively.** Feed only a node's own \`context/subagents/agent_*.md\` when spawning a subagent. |
| **L2 (Cleaned Raw)** | \`raw/main.cleaned.jsonl\`, \`raw/agents/*.jsonl\`, \`raw/blobs/*.txt\` | 5–15% of raw | **Grep/slice only** when exact historical tool output or line detail is needed. |

### Core Invariants
1. **Disk Is Source of Truth**: Historical \`Read\` payloads are collapsed; always read current workspace files before editing.
2. **Workflow Retry Coalescing**: Retried nodes are merged by logical key so already-recovered retries are never falsely flagged as failed.
3. **Automatic Secret Redaction**: API keys, JWTs, Bearer tokens, private keys, and URL passwords are masked across L0/L1/L2 by default.
4. **Agent-Agnostic First**: Works with **any** agent via \`cto prompt\` / \`cto export\`; OpenCode auto-dispatch (\`cto resume\`) is an optional convenience adapter.

## Agent Self-Service Workflow

\`\`\`bash
# 1. Discover interrupted / quota-failed Claude sessions
cto list --failed-only
cto list --json

# 2. Inspect a specific session before exporting
cto inspect <sessionId> --json

# 3. Export a 3-tier bundle to ./.cto/<slug>/ (also writes ./.cto/SKILL.md and PROMPT.md)
cto export <sessionId>

# 4. Generate a ready-to-paste handoff prompt for ANY agent (Codex, Cursor, Windsurf, OpenCode, etc.)
cto prompt <sessionId>                       # exports to <project>/.cto & prints prompt
cto prompt <sessionId> --lang zh             # Chinese prompt
cto prompt <sessionId> --save ./handoff.txt  # save prompt to a file
cto prompt ./path/to/.cto/<slug>             # print prompt from an existing bundle

# 5. Optional: One-click OpenCode master-agent takeover & live monitoring
cto resume --failed-only --since 24h --dry-run
cto resume <sessionId> --model <provider/model>
cto status
cto config set defaultModel <provider/model>
\`\`\`

## Multi-Agent Delegation Rules

- Read \`HANDOFF.md\` -> check **Multi-Agent & Workflow Dispatch Table**.
- Verify on disk whether partial edits already landed.
- For disjoint file scopes among failed/interrupted nodes, spawn parallel subagents and pass each subagent **only** its \`context/subagents/agent_<id>.md\` plus its \`context/workflows/<wf_id>.md\`.
- Add \`.cto/\` to \`.gitignore\` before committing.
`;
}

export function getAgentSkillManifest(): Record<string, unknown> {
  return {
    name: "cto",
    version: "1.0.0",
    repository: "https://github.com/aigotowork/cto",
    purpose:
      "Normalize Claude Code (~/.claude/) sessions, subagents, and multi-phase workflows into a 3-tier, secret-redacted Context Bundle for any AI coding agent.",
    tiers: {
      L0: ["HANDOFF.md", "PROMPT.md", "manifest.json"],
      L1: [
        "context/timeline.md",
        "context/files.md",
        "context/memory.md",
        "context/workflows/<wf_id>.md",
        "context/subagents/agent_<id>.md",
      ],
      L2: ["raw/main.cleaned.jsonl", "raw/agents/agent_<id>.jsonl", "raw/blobs/<id>.txt"],
    },
    commands: [
      { name: "list", usage: "cto list [--project <substr>] [--failed-only] [--limit <n>] [--json]", purpose: "Discover Claude Code sessions and flag unrecovered workflow or API/quota failures." },
      { name: "inspect", usage: "cto inspect <sessionId> [--json]", purpose: "Inspect turns, modified files, workflows, subagents, and compression stats." },
      { name: "export", usage: "cto export [sessionId] [--latest] [-o <dir>] [--no-raw] [--no-skill] [--no-redact] [--json]", purpose: "Export a 3-tier Context Bundle plus .cto/SKILL.md and PROMPT.md." },
      { name: "prompt", usage: "cto prompt <sessionId|bundleDir> [--latest] [-o <dir>] [--lang en|zh] [-m <text>] [--save <file>] [--json]", purpose: "Generate and optionally save a ready-to-paste handoff prompt for any agent (Codex, Cursor, OpenCode, etc.)." },
      { name: "resume", usage: "cto resume [sessionId...] [--failed-only] [--since <24h>] [--dry-run] [--model <spec>] [--force] [--json]", purpose: "Export into each project's .cto/ and dispatch an OpenCode master agent." },
      { name: "status", usage: "cto status [-p <substr>] [--json]", purpose: "Check live status and token usage of dispatched OpenCode sessions." },
      { name: "config", usage: "cto config [get|set|unset|path] [key] [value]", purpose: "Manage persistent defaults in ~/.config/cto/config.json." },
      { name: "skill", aliases: ["skills"], usage: "cto skill [show|install <dir>] [--json]", purpose: "Print or install the CTO Agent Skill & capability guide." },
    ],
    resources: {
      readme: "https://github.com/aigotowork/cto",
      skillRawUrl: "https://raw.githubusercontent.com/aigotowork/cto/main/SKILL.md",
      llmsTxtUrl: "https://raw.githubusercontent.com/aigotowork/cto/main/llms.txt",
      architectureDoc: "docs/ARCHITECTURE.md",
      dataFormatDoc: "docs/DATA_FORMAT.md",
    },
  };
}
