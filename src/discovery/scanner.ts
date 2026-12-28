import { existsSync } from "node:fs";
import { open, readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import type { SessionSummary } from "../domain/types.js";
import { streamJsonl } from "../parser/jsonl.js";

export interface ListSessionsOptions {
  claudeDir?: string;
  projectFilter?: string;
  limit?: number;
  failedOnly?: boolean;
}

export function resolveClaudeDir(claudeDir?: string): string {
  return claudeDir ?? process.env.CLAUDE_DIR ?? join(homedir(), ".claude");
}

export function decodeProjectDirName(encoded: string): string {
  if (!encoded.startsWith("-")) return encoded;
  return "/" + encoded.slice(1).replace(/-/g, "/");
}

interface SessionRegistryMeta {
  sessionId: string;
  cwd?: string;
  name?: string;
  status?: string;
  startedAt?: number;
  updatedAt?: number;
}

interface HistoryMeta {
  project?: string;
  lastPrompt?: string;
  lastTimestamp?: number;
}

async function readSessionRegistry(claudeDir: string): Promise<Map<string, SessionRegistryMeta>> {
  const map = new Map<string, SessionRegistryMeta>();
  const sessionsDir = join(claudeDir, "sessions");
  if (!existsSync(sessionsDir)) return map;

  const entries = await readdir(sessionsDir).catch(() => []);
  await Promise.all(
    entries
      .filter((e) => e.endsWith(".json"))
      .map(async (file) => {
        try {
          const raw = await readFile(join(sessionsDir, file), "utf8");
          const data = JSON.parse(raw) as Partial<SessionRegistryMeta>;
          if (typeof data.sessionId === "string") {
            const prev = map.get(data.sessionId);
            if (!prev || (data.updatedAt ?? 0) >= (prev.updatedAt ?? 0)) {
              map.set(data.sessionId, {
                sessionId: data.sessionId,
                cwd: typeof data.cwd === "string" ? data.cwd : undefined,
                name: typeof data.name === "string" ? data.name : undefined,
                status: typeof data.status === "string" ? data.status : undefined,
                startedAt: typeof data.startedAt === "number" ? data.startedAt : undefined,
                updatedAt: typeof data.updatedAt === "number" ? data.updatedAt : undefined,
              });
            }
          }
        } catch {
          // ignore malformed session registry files
        }
      })
  );
  return map;
}

async function readHistoryIndex(claudeDir: string): Promise<Map<string, HistoryMeta>> {
  const map = new Map<string, HistoryMeta>();
  const historyPath = join(claudeDir, "history.jsonl");
  if (!existsSync(historyPath)) return map;

  await streamJsonl(historyPath, (rec) => {
    const sid = rec.sessionId;
    if (typeof sid !== "string") return;
    const ts = typeof rec.timestamp === "number" ? rec.timestamp : 0;
    const prev = map.get(sid);
    if (!prev || ts >= (prev.lastTimestamp ?? 0)) {
      map.set(sid, {
        project: typeof rec.project === "string" ? rec.project : prev?.project,
        lastPrompt: typeof rec.display === "string" ? rec.display : prev?.lastPrompt,
        lastTimestamp: ts || prev?.lastTimestamp,
      });
    }
  });
  return map;
}

const API_ERROR_RE = /(?:API Error:\s*(?:403|429|500|502|503|529)|余额和订阅额度均不足|insufficient_quota|rate_limit_error|overloaded_error)/i;

async function journalHasUnrecoveredFailure(journalPath: string): Promise<boolean> {
  const nodeStatus = new Map<string, string>();
  const latestAgentForKey = new Map<string, string>();
  await streamJsonl(journalPath, (rec) => {
    const type = typeof rec.type === "string" ? rec.type : "";
    const agentId = typeof rec.agentId === "string" ? rec.agentId : undefined;
    if (!agentId) return;
    const logicalKey = typeof rec.key === "string" && rec.key ? rec.key : agentId;
    if (type === "started") {
      latestAgentForKey.set(logicalKey, agentId);
      nodeStatus.set(logicalKey, "interrupted");
    } else if (type === "result") {
      latestAgentForKey.set(logicalKey, agentId);
      nodeStatus.set(logicalKey, "completed");
    } else if (type === "failed") {
      const latest = latestAgentForKey.get(logicalKey);
      if (!latest || latest === agentId) {
        nodeStatus.set(logicalKey, "failed");
      }
    }
  });
  for (const status of nodeStatus.values()) {
    if (status === "failed" || status === "interrupted") return true;
  }
  return false;
}

async function detectTailApiError(jsonlPath: string, sizeBytes: number): Promise<boolean> {
  if (sizeBytes <= 0) return false;
  const readLen = Math.min(sizeBytes, 65536);
  const offset = Math.max(0, sizeBytes - readLen);
  let fh;
  try {
    fh = await open(jsonlPath, "r");
    const buf = Buffer.alloc(readLen);
    await fh.read(buf, 0, readLen, offset);
    const tail = buf.toString("utf8");
    const lines = tail.split("\n");
    // Inspect the last few assistant messages; if the latest assistant text is an API/quota error, flag it
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i]?.trim();
      if (!line || !line.startsWith("{")) continue;
      try {
        const rec = JSON.parse(line) as Record<string, unknown>;
        if (rec.type === "assistant") {
          const msg = rec.message as Record<string, unknown> | undefined;
          const content = msg?.content;
          if (Array.isArray(content)) {
            for (let j = content.length - 1; j >= 0; j--) {
              const blk = content[j] as Record<string, unknown> | undefined;
              if (blk?.type === "text" && typeof blk.text === "string" && blk.text.trim()) {
                return API_ERROR_RE.test(blk.text);
              }
              if (blk?.type === "tool_use") {
                return false;
              }
            }
          }
        }
      } catch {
        // skip truncated boundary line
      }
    }
    return false;
  } catch {
    return false;
  } finally {
    await fh?.close();
  }
}

async function inspectSessionArtifacts(sessionDir: string): Promise<{
  subagentCount: number;
  workflowCount: number;
  hasFailedWorkflowNode: boolean;
}> {
  let subagentCount = 0;
  let workflowCount = 0;
  let hasFailedWorkflowNode = false;

  if (!existsSync(sessionDir)) {
    return { subagentCount, workflowCount, hasFailedWorkflowNode };
  }

  const subagentsDir = join(sessionDir, "subagents");
  if (existsSync(subagentsDir)) {
    const entries = await readdir(subagentsDir).catch(() => []);
    subagentCount = entries.filter((e) => e.startsWith("agent-") && e.endsWith(".jsonl")).length;
  }

  const workflowsDir = join(sessionDir, "workflows");
  if (existsSync(workflowsDir)) {
    const wfFiles = await readdir(workflowsDir).catch(() => []);
    workflowCount = wfFiles.filter((e) => e.startsWith("wf_") && e.endsWith(".json")).length;
  }

  const wfSubDir = join(sessionDir, "subagents", "workflows");
  if (existsSync(wfSubDir)) {
    const wfDirs = await readdir(wfSubDir).catch(() => []);
    if (workflowCount === 0) {
      workflowCount = wfDirs.filter((d) => d.startsWith("wf_")).length;
    }
    for (const dir of wfDirs) {
      if (!dir.startsWith("wf_")) continue;
      const journalPath = join(wfSubDir, dir, "journal.jsonl");
      if (!existsSync(journalPath)) continue;
      try {
        if (await journalHasUnrecoveredFailure(journalPath)) {
          hasFailedWorkflowNode = true;
        }
      } catch {
        // ignore
      }
    }
  }

  return { subagentCount, workflowCount, hasFailedWorkflowNode };
}

async function peekSessionMetadata(jsonlPath: string): Promise<{
  title?: string;
  cwd?: string;
  lastPrompt?: string;
  startedAt?: string;
}> {
  let title: string | undefined;
  let cwd: string | undefined;
  let lastPrompt: string | undefined;
  let startedAt: string | undefined;

  await streamJsonl(jsonlPath, (rec) => {
    const type = rec.type;
    if (!startedAt && typeof rec.timestamp === "string") {
      startedAt = rec.timestamp;
    }
    if (!cwd && typeof rec.cwd === "string") {
      cwd = rec.cwd;
    }
    if (type === "attachment" && !cwd) {
      const att = rec.attachment as Record<string, unknown> | undefined;
      const snap = att?.snapshot as Record<string, unknown> | undefined;
      if (typeof snap?.workingDirectory === "string") {
        cwd = snap.workingDirectory;
      }
    }
    if (type === "ai-title" && typeof rec.aiTitle === "string" && rec.aiTitle.trim()) {
      title = rec.aiTitle.trim();
    }
    if (type === "last-prompt" && typeof rec.lastPrompt === "string" && rec.lastPrompt.trim()) {
      lastPrompt = rec.lastPrompt.trim();
    }
    if (type === "user" && !lastPrompt) {
      const msg = rec.message as Record<string, unknown> | undefined;
      if (typeof msg?.content === "string" && msg.content.trim()) {
        lastPrompt = msg.content.trim();
      }
    }
  });

  return { title, cwd, lastPrompt, startedAt };
}

function truncateLine(text: string, maxLen: number): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  if (oneLine.length <= maxLen) return oneLine;
  return oneLine.slice(0, maxLen - 1) + "…";
}

export async function listSessions(options: ListSessionsOptions = {}): Promise<SessionSummary[]> {
  const claudeDir = resolveClaudeDir(options.claudeDir);
  const projectsDir = join(claudeDir, "projects");
  if (!existsSync(projectsDir)) return [];

  const [registry, history, projectDirs] = await Promise.all([
    readSessionRegistry(claudeDir),
    readHistoryIndex(claudeDir),
    readdir(projectsDir, { withFileTypes: true }).catch(() => []),
  ]);

  const candidates: Array<{ projectEncoded: string; sessionId: string; jsonlPath: string; sessionDir: string }> = [];

  for (const dirent of projectDirs) {
    if (!dirent.isDirectory()) continue;
    const projectEncoded = dirent.name;
    const fullProjectDir = join(projectsDir, projectEncoded);
    const files = await readdir(fullProjectDir).catch(() => []);
    for (const file of files) {
      if (!file.endsWith(".jsonl")) continue;
      const sessionId = file.slice(0, -6);
      candidates.push({
        projectEncoded,
        sessionId,
        jsonlPath: join(fullProjectDir, file),
        sessionDir: join(fullProjectDir, sessionId),
      });
    }
  }

  const summaries = await Promise.all(
    candidates.map(async (c): Promise<SessionSummary> => {
      const [fileStat, artifacts] = await Promise.all([
        stat(c.jsonlPath),
        inspectSessionArtifacts(c.sessionDir),
      ]);
      const hasApiError = await detectTailApiError(c.jsonlPath, fileStat.size);
      const reg = registry.get(c.sessionId);
      const hist = history.get(c.sessionId);

      // Only stream-scan jsonl when title or cwd is missing from registry/history
      const needPeek = !reg?.name || !(reg?.cwd || hist?.project) || !hist?.lastPrompt;
      const peek = needPeek ? await peekSessionMetadata(c.jsonlPath) : {};

      const projectPath =
        reg?.cwd ?? hist?.project ?? peek.cwd ?? decodeProjectDirName(c.projectEncoded);
      const title =
        reg?.name ?? peek.title ?? (hist?.lastPrompt ? truncateLine(hist.lastPrompt, 60) : c.sessionId.slice(0, 8));
      const lastPromptPreview = truncateLine(hist?.lastPrompt ?? peek.lastPrompt ?? "", 120);
      const updatedMs = Math.max(fileStat.mtimeMs, reg?.updatedAt ?? 0, hist?.lastTimestamp ?? 0);

      return {
        sessionId: c.sessionId,
        shortId: c.sessionId.slice(0, 8),
        projectEncoded: c.projectEncoded,
        projectPath,
        projectName: basename(projectPath) || c.projectEncoded,
        title,
        lastPromptPreview,
        jsonlPath: c.jsonlPath,
        sizeBytes: fileStat.size,
        updatedAt: new Date(updatedMs).toISOString(),
        startedAt: reg?.startedAt
          ? new Date(reg.startedAt).toISOString()
          : peek.startedAt ?? null,
        status: reg?.status ?? "archived",
        subagentCount: artifacts.subagentCount,
        workflowCount: artifacts.workflowCount,
        hasFailedWorkflowNode: artifacts.hasFailedWorkflowNode,
        hasApiError,
      };
    })
  );

  let filtered = summaries;
  if (options.projectFilter) {
    const needle = options.projectFilter.toLowerCase();
    filtered = filtered.filter(
      (s) =>
        s.projectPath.toLowerCase().includes(needle) ||
        s.projectName.toLowerCase().includes(needle) ||
        s.projectEncoded.toLowerCase().includes(needle)
    );
  }
  if (options.failedOnly) {
    filtered = filtered.filter((s) => s.hasFailedWorkflowNode || s.hasApiError);
  }

  filtered.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));

  if (options.limit && options.limit > 0) {
    return filtered.slice(0, options.limit);
  }
  return filtered;
}

export async function resolveSession(
  sessionIdOrPrefix: string,
  options: { claudeDir?: string; projectFilter?: string } = {}
): Promise<SessionSummary> {
  const all = await listSessions({
    claudeDir: options.claudeDir,
    projectFilter: options.projectFilter,
  });
  const exact = all.find((s) => s.sessionId === sessionIdOrPrefix);
  if (exact) return exact;

  const matches = all.filter((s) =>
    s.sessionId.toLowerCase().startsWith(sessionIdOrPrefix.toLowerCase())
  );
  if (matches.length === 1) return matches[0]!;
  if (matches.length > 1) {
    const ids = matches.map((m) => `${m.shortId} (${m.projectName})`).join(", ");
    throw new Error(`Ambiguous session prefix "${sessionIdOrPrefix}". Matches: ${ids}`);
  }
  throw new Error(`Session not found: "${sessionIdOrPrefix}"`);
}
