import { existsSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import type {
  AgentExecutionStatus,
  CleanedEvent,
  CommandExecution,
  ConversationTurn,
  ExtractedSession,
  FileOperationSummary,
  ProjectMemoryEntry,
  SessionSummary,
  SubagentRecord,
  ToolCallRecord,
  WorkflowNodeRecord,
  WorkflowPhaseSpec,
  WorkflowRecord,
} from "../domain/types.js";
import { streamJsonl } from "./jsonl.js";
import { probeWorkspace } from "./workspace.js";

const NOISE_RECORD_TYPES = new Set([
  "api-request",
  "api-request-route",
  "api-request-blob",
  "api-request-shape",
  "mode",
  "permission-mode",
  "atis-latch",
  "call-started",
  "cost-state",
  "queue-operation",
  "tools-used",
  "file-history-snapshot",
  "file-history-delta",
  "last-prompt",
]);

interface ContentBlock {
  type?: string;
  text?: string;
  id?: string;
  name?: string;
  input?: Record<string, unknown>;
  tool_use_id?: string;
  content?: unknown;
  is_error?: boolean;
}

export interface ParseTranscriptResult {
  turns: ConversationTurn[];
  cleanedEvents: CleanedEvent[];
  commands: CommandExecution[];
  fileOps: Map<string, FileOperationSummary>;
  errors: string[];
  firstUserPrompt: string;
  lastAssistantText: string;
  droppedNoiseRecords: number;
  malformedLines: number;
  rawBytes: number;
  endedWithPendingToolUse: boolean;
}

function extractTextFromToolResult(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((item) => {
        if (typeof item === "string") return item;
        if (item && typeof item === "object" && typeof (item as ContentBlock).text === "string") {
          return (item as ContentBlock).text!;
        }
        return JSON.stringify(item);
      })
      .join("\n");
  }
  if (content && typeof content === "object") {
    return JSON.stringify(content);
  }
  return "";
}

function detectPersistedOutputPath(text: string): string | undefined {
  const m = text.match(/Full output saved to:\s*([^\s\n]+)/);
  return m?.[1];
}

function compactPreview(text: string, maxChars = 280): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return trimmed.slice(0, maxChars - 1) + "…";
}

function summarizeToolInput(name: string, input: Record<string, unknown>): {
  summary: string;
  filePath?: string;
  command?: string;
} {
  const filePath =
    typeof input.file_path === "string"
      ? input.file_path
      : typeof input.path === "string"
        ? input.path
        : undefined;

  if (name === "Read") {
    const offset = input.offset !== undefined ? ` offset=${input.offset}` : "";
    const limit = input.limit !== undefined ? ` limit=${input.limit}` : "";
    return { summary: `Read ${filePath ?? "<unknown>"}${offset}${limit}`, filePath };
  }
  if (name === "Edit") {
    const oldLen = typeof input.old_string === "string" ? input.old_string.length : 0;
    const newLen = typeof input.new_string === "string" ? input.new_string.length : 0;
    return { summary: `Edit ${filePath ?? "<unknown>"} (-${oldLen}c/+${newLen}c)`, filePath };
  }
  if (name === "Write") {
    const len = typeof input.content === "string" ? input.content.length : 0;
    return { summary: `Write ${filePath ?? "<unknown>"} (${len} chars)`, filePath };
  }
  if (name === "Bash") {
    const command = typeof input.command === "string" ? input.command : "";
    const desc = typeof input.description === "string" ? ` (${input.description})` : "";
    return {
      summary: `Bash: ${compactPreview(command.replace(/\s+/g, " "), 140)}${desc}`,
      command,
    };
  }
  if (name === "Agent") {
    const desc = typeof input.description === "string" ? input.description : "";
    const st = typeof input.subagent_type === "string" ? `[${input.subagent_type}] ` : "";
    return { summary: `Agent ${st}${desc || compactPreview(String(input.prompt ?? ""), 100)}` };
  }
  if (name === "Workflow") {
    const script = typeof input.script === "string" ? input.script : "";
    const nameMatch = script.match(/name:\s*['"]([^'"]+)['"]/);
    return { summary: `Workflow ${nameMatch?.[1] ?? "run"}` };
  }

  const keys = Object.keys(input).slice(0, 4).join(", ");
  return { summary: `${name}(${keys})`, filePath };
}

function recordFileOp(
  map: Map<string, FileOperationSummary>,
  filePath: string,
  op: "read" | "edit" | "write",
  timestamp: string | null,
  actor: string
): void {
  const existing = map.get(filePath);
  if (!existing) {
    map.set(filePath, {
      path: filePath,
      edits: op === "edit" ? 1 : 0,
      writes: op === "write" ? 1 : 0,
      reads: op === "read" ? 1 : 0,
      lastOp: op,
      lastTimestamp: timestamp,
      touchedBy: [actor],
    });
    return;
  }
  if (op === "edit") existing.edits++;
  if (op === "write") existing.writes++;
  if (op === "read") existing.reads++;
  existing.lastOp = op;
  if (timestamp) existing.lastTimestamp = timestamp;
  if (!existing.touchedBy.includes(actor)) existing.touchedBy.push(actor);
}

export async function parseTranscript(
  jsonlPath: string,
  actor: string
): Promise<ParseTranscriptResult> {
  const fileStat = await stat(jsonlPath);
  const turns: ConversationTurn[] = [];
  const cleanedEvents: CleanedEvent[] = [];
  const commands: CommandExecution[] = [];
  const fileOps = new Map<string, FileOperationSummary>();
  const errors: string[] = [];
  const toolCallById = new Map<string, ToolCallRecord>();
  const pendingToolIds = new Set<string>();

  let seq = 0;
  let currentTurn: ConversationTurn | null = null;
  let firstUserPrompt = "";
  let lastAssistantText = "";
  let droppedNoiseRecords = 0;

  const res = await streamJsonl(jsonlPath, (rec) => {
    const type = typeof rec.type === "string" ? rec.type : "";
    const timestamp = typeof rec.timestamp === "string" ? rec.timestamp : null;

    if (NOISE_RECORD_TYPES.has(type) || type === "ai-title" || type === "attachment") {
      droppedNoiseRecords++;
      return;
    }

    if (type === "system") {
      const hookErrors = Array.isArray(rec.hookErrors) ? rec.hookErrors : [];
      if (hookErrors.length > 0) {
        const errText = hookErrors.map(String).join("; ");
        errors.push(errText);
        cleanedEvents.push({
          seq: ++seq,
          timestamp,
          role: "system",
          text: `System hook error: ${errText}`,
        });
      } else {
        droppedNoiseRecords++;
      }
      return;
    }

    const message = rec.message as Record<string, unknown> | undefined;
    if (!message || typeof message !== "object") return;

    if (type === "user") {
      const content = message.content;
      if (typeof content === "string") {
        const text = content.trim();
        if (!text) return;
        if (!firstUserPrompt) firstUserPrompt = text;
        currentTurn = {
          index: turns.length + 1,
          timestamp,
          userPrompt: text,
          assistantTexts: [],
          toolCalls: [],
          errors: [],
        };
        turns.push(currentTurn);
        cleanedEvents.push({ seq: ++seq, timestamp, role: "user", text });
        return;
      }

      if (Array.isArray(content)) {
        const userTextParts: string[] = [];
        for (const rawBlock of content) {
          if (!rawBlock || typeof rawBlock !== "object") continue;
          const block = rawBlock as ContentBlock;
          if (block.type === "text" && typeof block.text === "string" && block.text.trim()) {
            userTextParts.push(block.text.trim());
          } else if (block.type === "tool_result" && typeof block.tool_use_id === "string") {
            const toolUseId = block.tool_use_id;
            pendingToolIds.delete(toolUseId);
            const rawText = extractTextFromToolResult(block.content);
            const isError = Boolean(block.is_error);
            const persistedOutputPath = detectPersistedOutputPath(rawText);
            const tc = toolCallById.get(toolUseId);
            const resultBytes = Buffer.byteLength(rawText, "utf8");

            let summaryText = rawText;
            if (tc?.name === "Read" && !isError) {
              const lineCount = rawText ? rawText.split("\n").length : 0;
              summaryText = `[Read output collapsed: ${tc.filePath ?? "file"}, ${lineCount} lines, ${resultBytes} bytes — read current file from disk]`;
            } else if (persistedOutputPath) {
              summaryText = `[Persisted tool output: ${persistedOutputPath} (${resultBytes} bytes preview)]\n${compactPreview(rawText, 300)}`;
            }

            if (tc) {
              tc.isError = isError;
              tc.resultBytes = resultBytes;
              tc.resultPreview = summaryText;
              tc.persistedOutputPath = persistedOutputPath;
            }

            if (tc?.name === "Bash") {
              commands.push({
                toolUseId,
                command: tc.command ?? "",
                timestamp,
                isError,
                outputPreview: rawText,
                outputBytes: resultBytes,
                actor,
              });
            }

            if (isError) {
              const errLine = `${tc?.name ?? "Tool"} error: ${compactPreview(rawText, 240)}`;
              errors.push(errLine);
              currentTurn?.errors.push(errLine);
            }

            cleanedEvents.push({
              seq: ++seq,
              timestamp,
              role: "tool_result",
              toolResult: {
                toolUseId,
                toolName: tc?.name,
                isError,
                summary: summaryText,
                persistedOutputPath,
              },
            });
          }
        }

        if (userTextParts.length > 0) {
          const joined = userTextParts.join("\n\n");
          if (!firstUserPrompt) firstUserPrompt = joined;
          currentTurn = {
            index: turns.length + 1,
            timestamp,
            userPrompt: joined,
            assistantTexts: [],
            toolCalls: [],
            errors: [],
          };
          turns.push(currentTurn);
          cleanedEvents.push({ seq: ++seq, timestamp, role: "user", text: joined });
        }
      }
      return;
    }

    if (type === "assistant") {
      const content = message.content;
      if (!Array.isArray(content)) return;
      for (const rawBlock of content) {
        if (!rawBlock || typeof rawBlock !== "object") continue;
        const block = rawBlock as ContentBlock;
        if (block.type === "text" && typeof block.text === "string" && block.text.trim()) {
          const text = block.text.trim();
          lastAssistantText = text;
          if (!currentTurn) {
            currentTurn = {
              index: turns.length + 1,
              timestamp,
              userPrompt: "(continued session)",
              assistantTexts: [],
              toolCalls: [],
              errors: [],
            };
            turns.push(currentTurn);
          }
          currentTurn.assistantTexts.push(text);
          cleanedEvents.push({ seq: ++seq, timestamp, role: "assistant", text });
        } else if (block.type === "tool_use" && typeof block.name === "string") {
          const id = typeof block.id === "string" ? block.id : `tool_${seq}`;
          const input = (block.input && typeof block.input === "object" ? block.input : {}) as Record<
            string,
            unknown
          >;
          const info = summarizeToolInput(block.name, input);
          const tc: ToolCallRecord = {
            id,
            name: block.name,
            inputSummary: info.summary,
            filePath: info.filePath,
            command: info.command,
            timestamp,
            isError: false,
            resultPreview: "",
            resultBytes: 0,
          };
          toolCallById.set(id, tc);
          pendingToolIds.add(id);
          if (!currentTurn) {
            currentTurn = {
              index: turns.length + 1,
              timestamp,
              userPrompt: "(continued session)",
              assistantTexts: [],
              toolCalls: [],
              errors: [],
            };
            turns.push(currentTurn);
          }
          currentTurn.toolCalls.push(tc);

          if (info.filePath) {
            if (block.name === "Read") recordFileOp(fileOps, info.filePath, "read", timestamp, actor);
            else if (block.name === "Edit") recordFileOp(fileOps, info.filePath, "edit", timestamp, actor);
            else if (block.name === "Write") recordFileOp(fileOps, info.filePath, "write", timestamp, actor);
          }

          cleanedEvents.push({
            seq: ++seq,
            timestamp,
            role: "assistant",
            toolUse: {
              id,
              name: block.name,
              summary: info.summary,
              filePath: info.filePath,
            },
          });
        }
      }
    }
  });

  return {
    turns,
    cleanedEvents,
    commands,
    fileOps,
    errors,
    firstUserPrompt,
    lastAssistantText,
    droppedNoiseRecords,
    malformedLines: res.malformedLines,
    rawBytes: fileStat.size,
    endedWithPendingToolUse: pendingToolIds.size > 0,
  };
}

async function readJsonSafe<T>(filePath: string): Promise<T | null> {
  try {
    const raw = await readFile(filePath, "utf8");
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

interface AgentMetaJson {
  agentType?: string;
  description?: string;
  toolUseId?: string;
  workflowPhase?: string;
  model?: string;
  finished?: boolean;
}

async function parseSubagentFile(
  jsonlPath: string,
  source: "standalone" | "workflow",
  overrides?: { workflowRunId?: string; label?: string; phase?: string; status?: AgentExecutionStatus; structuredResult?: unknown }
): Promise<SubagentRecord> {
  const filename = jsonlPath.split("/").pop() ?? "agent-unknown.jsonl";
  const agentId = filename.replace(/^agent-/, "").replace(/\.jsonl$/, "");
  const metaPath = jsonlPath.replace(/\.jsonl$/, ".meta.json");
  const meta = (await readJsonSafe<AgentMetaJson>(metaPath)) ?? {};

  const actorLabel = overrides?.label ?? meta.description ?? agentId;
  const parsed = await parseTranscript(jsonlPath, `agent:${actorLabel}`);

  let status: AgentExecutionStatus = overrides?.status ?? "unknown";
  if (status === "unknown") {
    if (meta.finished === true) status = "completed";
    else if (parsed.endedWithPendingToolUse) status = "interrupted";
    else if (parsed.lastAssistantText) status = "completed";
    else status = "interrupted";
  }

  const modifiedFiles: string[] = [];
  const readFiles: string[] = [];
  for (const op of parsed.fileOps.values()) {
    if (op.edits > 0 || op.writes > 0) modifiedFiles.push(op.path);
    else readFiles.push(op.path);
  }

  return {
    agentId,
    source,
    workflowRunId: overrides?.workflowRunId,
    workflowPhase: overrides?.phase ?? meta.workflowPhase,
    label: actorLabel,
    agentType: meta.agentType ?? (source === "workflow" ? "workflow-subagent" : "general-purpose"),
    description: meta.description ?? actorLabel,
    toolUseId: meta.toolUseId,
    model: meta.model,
    status,
    prompt: parsed.firstUserPrompt,
    finalResponse: parsed.lastAssistantText,
    structuredResult: overrides?.structuredResult,
    modifiedFiles,
    readFiles,
    commands: parsed.commands,
    errors: parsed.errors,
    cleanedEvents: parsed.cleanedEvents,
    rawBytes: parsed.rawBytes,
    malformedLines: parsed.malformedLines,
    jsonlPath,
  };
}

interface WorkflowDefinitionJson {
  runId?: string;
  workflowName?: string;
  status?: string;
  timestamp?: string;
  durationMs?: number;
  defaultModel?: string;
  summary?: string;
  script?: string;
  scriptPath?: string;
  phases?: Array<{ title?: string; detail?: string }>;
}

function mapWorkflowStatus(raw: string | undefined, nodes: WorkflowNodeRecord[]): AgentExecutionStatus {
  if (raw === "completed" || raw === "done" || raw === "succeeded") {
    if (nodes.some((n) => n.status === "failed" || n.status === "interrupted")) {
      return "failed";
    }
    return "completed";
  }
  if (raw === "failed" || raw === "error" || raw === "cancelled" || raw === "aborted") {
    return "failed";
  }
  if (raw === "running" || raw === "in_progress") return "running";
  if (nodes.some((n) => n.status === "failed")) return "failed";
  if (nodes.some((n) => n.status === "interrupted" || n.status === "running")) return "interrupted";
  if (nodes.length > 0 && nodes.every((n) => n.status === "completed")) return "completed";
  return "unknown";
}

function extractWorkflowDescription(script: string): string {
  const m = script.match(/description:\s*['"`]([^'"`]+)['"`]/);
  return m?.[1]?.trim() ?? "";
}

async function parseWorkflows(sessionDir: string): Promise<{
  workflows: WorkflowRecord[];
  workflowSubagents: SubagentRecord[];
}> {
  const workflows: WorkflowRecord[] = [];
  const workflowSubagents: SubagentRecord[] = [];
  const wfDefDir = join(sessionDir, "workflows");
  const wfSubDir = join(sessionDir, "subagents", "workflows");

  const runIds = new Set<string>();
  if (existsSync(wfDefDir)) {
    const files = await readdir(wfDefDir).catch(() => []);
    for (const f of files) {
      if (f.startsWith("wf_") && f.endsWith(".json")) {
        runIds.add(f.slice(0, -5));
      }
    }
  }
  if (existsSync(wfSubDir)) {
    const dirs = await readdir(wfSubDir).catch(() => []);
    for (const d of dirs) {
      if (d.startsWith("wf_")) runIds.add(d);
    }
  }

  for (const runId of [...runIds].sort()) {
    const def = (await readJsonSafe<WorkflowDefinitionJson>(join(wfDefDir, `${runId}.json`))) ?? {};
    const nodeDir = join(wfSubDir, runId);
    const journalPath = join(nodeDir, "journal.jsonl");

    const nodeByKey = new Map<string, WorkflowNodeRecord>();
    const keyByAgentId = new Map<string, string>();
    let journalEventsCount = 0;

    if (existsSync(journalPath)) {
      await streamJsonl(journalPath, (rec) => {
        journalEventsCount++;
        const type = typeof rec.type === "string" ? rec.type : "";
        const agentId = typeof rec.agentId === "string" ? rec.agentId : undefined;
        if (!agentId) return;
        const logicalKey = typeof rec.key === "string" && rec.key ? rec.key : agentId;
        keyByAgentId.set(agentId, logicalKey);

        const existing = nodeByKey.get(logicalKey);
        if (type === "started") {
          const prevIds = existing?.previousAgentIds ? [...existing.previousAgentIds] : [];
          if (existing && existing.agentId !== agentId && !prevIds.includes(existing.agentId)) {
            prevIds.push(existing.agentId);
          }
          nodeByKey.set(logicalKey, {
            agentId,
            key: logicalKey,
            label: typeof rec.label === "string" ? rec.label : existing?.label ?? agentId,
            phase: typeof rec.phase === "string" ? rec.phase : existing?.phase ?? "Default",
            status: "interrupted",
            attempts: (existing?.attempts ?? 0) + (existing?.agentId === agentId ? 0 : 1),
            previousAgentIds: prevIds.length > 0 ? prevIds : undefined,
            structuredResult: existing?.structuredResult,
          });
        } else if (type === "result") {
          const prevIds = existing?.previousAgentIds ? [...existing.previousAgentIds] : [];
          if (existing && existing.agentId !== agentId && !prevIds.includes(existing.agentId)) {
            prevIds.push(existing.agentId);
          }
          nodeByKey.set(logicalKey, {
            agentId,
            key: logicalKey,
            label: existing?.label ?? agentId,
            phase: existing?.phase ?? "Default",
            status: "completed",
            attempts: existing?.attempts ?? 1,
            previousAgentIds: prevIds.length > 0 ? prevIds : undefined,
            structuredResult: rec.result,
          });
        } else if (type === "failed") {
          // Only apply failure if this attempt is still the latest attempt for the logical key
          if (!existing || existing.agentId === agentId) {
            nodeByKey.set(logicalKey, {
              agentId,
              key: logicalKey,
              label: existing?.label ?? agentId,
              phase: existing?.phase ?? "Default",
              status: "failed",
              attempts: existing?.attempts ?? 1,
              previousAgentIds: existing?.previousAgentIds,
              marksFollowers: Boolean(rec.marksFollowers),
              structuredResult: existing?.structuredResult,
            });
          }
        }
      });
    }

    // Also discover any agent-*.jsonl in nodeDir and link to winning attempt (or standalone node)
    if (existsSync(nodeDir)) {
      const entries = await readdir(nodeDir).catch(() => []);
      for (const file of entries) {
        if (!file.startsWith("agent-") || !file.endsWith(".jsonl")) continue;
        const agentId = file.slice(6, -6);
        const logicalKey = keyByAgentId.get(agentId);
        const existing = logicalKey ? nodeByKey.get(logicalKey) : nodeByKey.get(agentId);
        const isLatestAttempt = !existing || existing.agentId === agentId;
        const sub = await parseSubagentFile(join(nodeDir, file), "workflow", {
          workflowRunId: runId,
          label: existing?.label,
          phase: existing?.phase,
          status: isLatestAttempt ? existing?.status : "failed",
          structuredResult: isLatestAttempt ? existing?.structuredResult : undefined,
        });
        workflowSubagents.push(sub);
        if (existing) {
          if (isLatestAttempt) {
            existing.subagent = sub;
          }
        } else {
          nodeByKey.set(agentId, {
            agentId,
            label: sub.label,
            phase: sub.workflowPhase ?? "Default",
            status: sub.status,
            attempts: 1,
            subagent: sub,
          });
        }
      }
    }

    const nodes = [...nodeByKey.values()];
    const script = typeof def.script === "string" ? def.script : "";
    const phases: WorkflowPhaseSpec[] = Array.isArray(def.phases)
      ? def.phases
          .filter((p) => p && typeof p.title === "string")
          .map((p) => ({ title: p.title!, detail: p.detail }))
      : [];

    workflows.push({
      runId,
      workflowName: def.workflowName ?? runId,
      description: extractWorkflowDescription(script),
      status: mapWorkflowStatus(def.status, nodes),
      timestamp: def.timestamp ?? null,
      durationMs: def.durationMs,
      defaultModel: def.defaultModel,
      summary: def.summary,
      phases,
      scriptPreview: script.slice(0, 2000),
      scriptPath: def.scriptPath,
      nodes,
      journalEventsCount,
    });
  }

  return { workflows, workflowSubagents };
}

async function loadProjectMemories(projectDir: string): Promise<ProjectMemoryEntry[]> {
  const memDir = join(projectDir, "memory");
  if (!existsSync(memDir)) return [];
  const entries = await readdir(memDir).catch(() => []);
  const mdFiles = entries.filter((e) => e.endsWith(".md")).sort();
  const memories: ProjectMemoryEntry[] = [];
  for (const filename of mdFiles) {
    const fullPath = join(memDir, filename);
    try {
      const content = await readFile(fullPath, "utf8");
      memories.push({ filename, path: fullPath, content: content.trim() });
    } catch {
      // ignore unreadable memory files
    }
  }
  return memories;
}

function mergeFileOps(
  target: Map<string, FileOperationSummary>,
  subagents: SubagentRecord[]
): FileOperationSummary[] {
  for (const sub of subagents) {
    const actor = `agent:${sub.label}`;
    for (const p of sub.modifiedFiles) {
      recordFileOp(target, p, "edit", null, actor);
    }
    for (const p of sub.readFiles) {
      recordFileOp(target, p, "read", null, actor);
    }
  }
  return [...target.values()].sort((a, b) => {
    const aMod = a.edits + a.writes;
    const bMod = b.edits + b.writes;
    if (aMod !== bMod) return bMod - aMod;
    if (a.reads !== b.reads) return b.reads - a.reads;
    return a.path.localeCompare(b.path);
  });
}

export async function parseSession(summary: SessionSummary): Promise<ExtractedSession> {
  const projectDir = dirname(summary.jsonlPath);
  const sessionDir = join(projectDir, summary.sessionId);

  const [mainParsed, wfParsed, memories, workspace] = await Promise.all([
    parseTranscript(summary.jsonlPath, "main"),
    parseWorkflows(sessionDir),
    loadProjectMemories(projectDir),
    probeWorkspace(summary.projectPath),
  ]);

  const standaloneSubagents: SubagentRecord[] = [];
  const subagentsDir = join(sessionDir, "subagents");
  if (existsSync(subagentsDir)) {
    const entries = await readdir(subagentsDir).catch(() => []);
    const jsonlFiles = entries
      .filter((e) => e.startsWith("agent-") && e.endsWith(".jsonl"))
      .sort();
    for (const file of jsonlFiles) {
      const sub = await parseSubagentFile(join(subagentsDir, file), "standalone");
      standaloneSubagents.push(sub);
    }
  }

  const allSubagents = [...standaloneSubagents, ...wfParsed.workflowSubagents];
  const files = mergeFileOps(mainParsed.fileOps, allSubagents);

  const rawBytes =
    mainParsed.rawBytes + allSubagents.reduce((sum, s) => sum + s.rawBytes, 0);
  const malformedLines =
    mainParsed.malformedLines + allSubagents.reduce((sum, s) => sum + s.malformedLines, 0);

  return {
    summary,
    turns: mainParsed.turns,
    cleanedEvents: mainParsed.cleanedEvents,
    files,
    commands: mainParsed.commands,
    subagents: allSubagents,
    workflows: wfParsed.workflows,
    memories,
    workspace,
    rawBytes,
    droppedNoiseRecords: mainParsed.droppedNoiseRecords,
    malformedLines,
  };
}
