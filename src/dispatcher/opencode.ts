import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { OpenCode } from "@opencode/client";
import { Service } from "@opencode/client/service";
import { readCtoConfig } from "../config/config.js";
import { listSessions, resolveSession } from "../discovery/scanner.js";
import type {
  BundleManifest,
  DispatchedStatusItem,
  OpenCodeModelSpec,
  OpenCodeSessionClient,
  OpenCodeSessionStatusInfo,
  ResumeBatchResult,
  ResumeItemResult,
  ResumeOptions,
  SessionSummary,
  StatusReport,
} from "../domain/types.js";
import { exportSession, readCtoIndex, recordOpenCodeDispatch } from "../exporter/exporter.js";

export function parseModelSpec(spec: string): OpenCodeModelSpec {
  const trimmed = spec.trim();
  const slashIdx = trimmed.indexOf("/");
  if (slashIdx <= 0 || slashIdx === trimmed.length - 1) {
    throw new Error(
      `Invalid model format "${spec}". Expected "provider/model" or "provider/model#variant".`
    );
  }
  const providerID = trimmed.slice(0, slashIdx);
  const rest = trimmed.slice(slashIdx + 1);
  const hashIdx = rest.indexOf("#");
  if (hashIdx === -1) {
    return { providerID, id: rest };
  }
  const id = rest.slice(0, hashIdx);
  const variant = rest.slice(hashIdx + 1);
  if (!id || !variant) {
    throw new Error(
      `Invalid model format "${spec}". Expected "provider/model" or "provider/model#variant".`
    );
  }
  return { providerID, id, variant };
}

export function parseSinceDuration(since: string, nowMs = Date.now()): number {
  const trimmed = since.trim();
  const rel = trimmed.match(/^(\d+(?:\.\d+)?)([smhd])$/i);
  if (rel) {
    const value = Number(rel[1]);
    const unit = rel[2]!.toLowerCase();
    const mult =
      unit === "s"
        ? 1000
        : unit === "m"
          ? 60_000
          : unit === "h"
            ? 3_600_000
            : 86_400_000;
    return nowMs - value * mult;
  }
  const parsed = Date.parse(trimmed);
  if (Number.isNaN(parsed)) {
    throw new Error(
      `Invalid --since value "${since}". Use relative duration (e.g. 12h, 24h, 7d) or ISO date.`
    );
  }
  return parsed;
}

export async function createOpenCodeClient(options?: {
  serverUrl?: string;
}): Promise<OpenCodeSessionClient> {
  let baseUrl: string;
  let headers: Record<string, string> | undefined;

  if (options?.serverUrl) {
    baseUrl = options.serverUrl;
  } else {
    const endpoint = await Service.ensure();
    baseUrl = endpoint.url;
    headers = Service.headers(endpoint);
  }

  const rawClient = OpenCode.make({ baseUrl, headers });

  return {
    serverUrl: baseUrl,
    async createSession(input) {
      const session = await rawClient.session.create({
        title: input.title,
        agent: input.agent ?? null,
        model: input.model ?? null,
        location: { directory: input.directory },
        metadata: input.metadata ?? null,
      });
      return { id: session.id };
    },
    async sendPrompt(input) {
      await rawClient.session.prompt({
        sessionID: input.sessionID,
        text: input.text,
        metadata: input.metadata,
      });
    },
    async getActiveSessions() {
      const active = await rawClient.session.active();
      const out: Record<string, { type: string }> = {};
      for (const [sid, val] of Object.entries(active)) {
        out[sid] = { type: val.type };
      }
      return out;
    },
    async getSessionInfo(sessionID: string): Promise<OpenCodeSessionStatusInfo | null> {
      try {
        const info = await rawClient.session.get({ sessionID });
        return {
          id: info.id,
          title: info.title,
          outcome: info.outcome,
          isActive: false,
          updatedAt: info.time?.updated ? new Date(info.time.updated).toISOString() : undefined,
          tokens: info.tokens
            ? { input: info.tokens.input ?? 0, output: info.tokens.output ?? 0 }
            : undefined,
        };
      } catch {
        return null;
      }
    },
  };
}

export function buildMasterResumePrompt(
  bundleDir: string,
  manifest: BundleManifest,
  extraInstruction?: string
): string {
  const handoffPath = join(bundleDir, "HANDOFF.md");
  const skillPath = manifest.files.skill ? join(dirname(bundleDir), "SKILL.md") : null;
  const pendingNodes = manifest.metrics.workflowNodesFailedOrIncomplete;

  const lines: string[] = [
    `你现在作为项目 \`${manifest.session.projectPath}\` 的主控 Agent，接管此前因中断/额度不足停止的 Claude Code 会话（${manifest.session.title}，ID: ${manifest.session.shortId}）。`,
    "",
    "请严格按以下协议推进：",
    skillPath
      ? `1. 先读取 \`${skillPath}\`（交接协议）和 \`${handoffPath}\`（L0 摘要）。`
      : `1. 先读取 \`${handoffPath}\`（L0 摘要）。`,
    `2. 以当前工作区磁盘代码为唯一事实源，切勿盲信历史 Read 摘要；按需下钻读取 \`${join(bundleDir, "context")}/\`（L1）或检索 \`${join(bundleDir, "raw")}/\`（L2）。`,
  ];

  if (pendingNodes > 0) {
    lines.push(
      `3. \`HANDOFF.md\` 中记录了 ${pendingNodes} 个失败或未完成的 workflow/子任务节点。请先核对磁盘现状，对文件范围互不冲突的剩余任务，使用子 Agent（subagent）并发分派推进，每个子 Agent 只传入其对应的 \`context/subagents/agent_*.md\` 与相关 workflow 约束。`
    );
  } else {
    lines.push(
      `3. 核对 \`HANDOFF.md\` 中的中断诊断与未完成事项；如存在可拆分的独立子任务，可由你作为主控分派子 Agent 并发完成。`
    );
  }

  lines.push("4. 完成修改后运行聚焦测试验证，确保无遗留问题并汇总结果。");

  if (extraInstruction?.trim()) {
    lines.push("", "补充指示：", extraInstruction.trim());
  }

  return lines.join("\n");
}

async function selectTargetSessions(options: ResumeOptions): Promise<SessionSummary[]> {
  const claudeDir = options.claudeDir;
  const projectFilter = options.projectFilter;

  if (options.sessionIds && options.sessionIds.length > 0) {
    const resolved: SessionSummary[] = [];
    const seen = new Set<string>();
    for (const id of options.sessionIds) {
      const s = await resolveSession(id, { claudeDir, projectFilter });
      if (!seen.has(s.sessionId)) {
        seen.add(s.sessionId);
        resolved.push(s);
      }
    }
    return resolved;
  }

  if (!options.failedOnly && !options.latest && !options.since && !projectFilter) {
    throw new Error(
      "Specify <sessionId...>, or use --failed-only / --latest / --project / --since to select sessions."
    );
  }

  let sessions = await listSessions({
    claudeDir,
    projectFilter,
    failedOnly: options.failedOnly,
  });

  if (options.since) {
    const cutoffMs = parseSinceDuration(options.since);
    sessions = sessions.filter((s) => Date.parse(s.updatedAt) >= cutoffMs);
  }

  if (options.latest) {
    return sessions.slice(0, 1);
  }
  if (options.limit && options.limit > 0) {
    return sessions.slice(0, options.limit);
  }
  return sessions;
}

export async function resumeSessions(options: ResumeOptions): Promise<ResumeBatchResult> {
  const userConfig = await readCtoConfig();
  const effectiveModel = options.model ?? userConfig.defaultModel;
  const effectiveAgent = options.agent ?? userConfig.defaultAgent;
  const effectiveServerUrl = options.serverUrl ?? userConfig.defaultServerUrl;

  const targets = await selectTargetSessions(options);
  const dryRun = Boolean(options.dryRun);
  const force = Boolean(options.force);
  const modelSpec = effectiveModel ? parseModelSpec(effectiveModel) : undefined;

  let client: OpenCodeSessionClient | undefined = options.client;
  const items: ResumeItemResult[] = [];

  for (const session of targets) {
    const outputRoot = resolve(options.outputRoot ?? join(session.projectPath, ".cto"));

    if (!existsSync(session.projectPath)) {
      items.push({
        claudeSessionId: session.sessionId,
        shortId: session.shortId,
        title: session.title,
        projectPath: session.projectPath,
        outputRoot,
        status: "skipped_missing_workspace",
        reason: `Workspace directory does not exist: ${session.projectPath}`,
      });
      continue;
    }

    const existingIndex = await readCtoIndex(outputRoot);
    const existingEntry = existingIndex?.bundles.find((b) => b.sessionId === session.sessionId);
    if (!force && existingEntry?.dispatch?.opencodeSessionId) {
      items.push({
        claudeSessionId: session.sessionId,
        shortId: session.shortId,
        title: session.title,
        projectPath: session.projectPath,
        outputRoot,
        bundleDir: join(outputRoot, existingEntry.slug),
        handoffPath: join(outputRoot, existingEntry.handoffPath),
        opencodeSessionId: existingEntry.dispatch.opencodeSessionId,
        serverUrl: existingEntry.dispatch.serverUrl,
        status: "skipped_already_dispatched",
        reason: `Already dispatched to OpenCode session ${existingEntry.dispatch.opencodeSessionId} (pass --force to create a new session).`,
        attachCommand: `opencode -s ${existingEntry.dispatch.opencodeSessionId}`,
      });
      continue;
    }

    if (dryRun) {
      items.push({
        claudeSessionId: session.sessionId,
        shortId: session.shortId,
        title: session.title,
        projectPath: session.projectPath,
        outputRoot,
        status: "dry_run",
        reason: `Would export to ${outputRoot} and dispatch OpenCode master agent in ${session.projectPath}`,
      });
      continue;
    }

    try {
      const exported = await exportSession({
        sessionId: session.sessionId,
        claudeDir: options.claudeDir,
        outputRoot,
        includeRaw: options.includeRaw,
        writeSkill: options.writeSkill,
        summarizer: options.summarizer,
      });

      if (!client) {
        client = await createOpenCodeClient({ serverUrl: effectiveServerUrl });
      }

      const created = await client.createSession({
        directory: session.projectPath,
        title: `[CTO] ${session.title}`,
        agent: effectiveAgent,
        model: modelSpec,
        metadata: {
          source: "cto",
          claudeSessionId: session.sessionId,
          ctoBundleDir: exported.bundleDir,
        },
      });

      const promptText = buildMasterResumePrompt(
        exported.bundleDir,
        exported.manifest,
        options.extraInstruction
      );

      await client.sendPrompt({
        sessionID: created.id,
        text: promptText,
        metadata: {
          source: "cto",
          claudeSessionId: session.sessionId,
        },
      });

      await recordOpenCodeDispatch(outputRoot, session.sessionId, {
        opencodeSessionId: created.id,
        serverUrl: client.serverUrl,
        dispatchedAt: new Date().toISOString(),
        agent: effectiveAgent,
        model: effectiveModel,
      });

      items.push({
        claudeSessionId: session.sessionId,
        shortId: session.shortId,
        title: session.title,
        projectPath: session.projectPath,
        outputRoot,
        bundleDir: exported.bundleDir,
        handoffPath: exported.handoffPath,
        opencodeSessionId: created.id,
        serverUrl: client.serverUrl,
        status: "dispatched",
        attachCommand: `opencode -s ${created.id}`,
      });
    } catch (err) {
      items.push({
        claudeSessionId: session.sessionId,
        shortId: session.shortId,
        title: session.title,
        projectPath: session.projectPath,
        outputRoot,
        status: "error",
        reason: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return {
    dryRun,
    totalMatched: targets.length,
    dispatched: items.filter((i) => i.status === "dispatched").length,
    skipped: items.filter(
      (i) => i.status === "skipped_already_dispatched" || i.status === "skipped_missing_workspace"
    ).length,
    errors: items.filter((i) => i.status === "error").length,
    items,
  };
}

export interface StatusOptions {
  claudeDir?: string;
  projectFilter?: string;
  outputRoots?: string[];
  serverUrl?: string;
  client?: OpenCodeSessionClient;
}

export async function getResumeStatus(options: StatusOptions = {}): Promise<StatusReport> {
  const userConfig = await readCtoConfig();
  const roots = new Set<string>();

  if (options.outputRoots && options.outputRoots.length > 0) {
    for (const r of options.outputRoots) roots.add(resolve(r));
  } else {
    const sessions = await listSessions({
      claudeDir: options.claudeDir,
      projectFilter: options.projectFilter,
    });
    for (const s of sessions) {
      const ctoDir = join(s.projectPath, ".cto");
      if (existsSync(join(ctoDir, "index.json"))) {
        roots.add(ctoDir);
      }
    }
    const cwdCto = join(process.cwd(), ".cto");
    if (existsSync(join(cwdCto, "index.json"))) {
      roots.add(cwdCto);
    }
  }

  const dispatchedEntries: Array<{
    claudeSessionId: string;
    title: string;
    projectPath: string;
    opencodeSessionId: string;
    serverUrl: string;
    dispatchedAt: string;
  }> = [];
  const seenOc = new Set<string>();

  for (const root of roots) {
    const idx = await readCtoIndex(root);
    if (!idx) continue;
    for (const b of idx.bundles) {
      if (!b.dispatch?.opencodeSessionId) continue;
      if (seenOc.has(b.dispatch.opencodeSessionId)) continue;
      seenOc.add(b.dispatch.opencodeSessionId);
      dispatchedEntries.push({
        claudeSessionId: b.sessionId,
        title: b.title,
        projectPath: b.projectPath,
        opencodeSessionId: b.dispatch.opencodeSessionId,
        serverUrl: b.dispatch.serverUrl,
        dispatchedAt: b.dispatch.dispatchedAt,
      });
    }
  }

  dispatchedEntries.sort((a, b) => b.dispatchedAt.localeCompare(a.dispatchedAt));

  let client = options.client;
  if (!client && dispatchedEntries.length > 0) {
    client = await createOpenCodeClient({
      serverUrl: options.serverUrl ?? userConfig.defaultServerUrl,
    });
  }

  const activeMap = client?.getActiveSessions ? await client.getActiveSessions() : {};
  const items: DispatchedStatusItem[] = await Promise.all(
    dispatchedEntries.map(async (entry): Promise<DispatchedStatusItem> => {
      const active = activeMap[entry.opencodeSessionId];
      const info = client?.getSessionInfo
        ? await client.getSessionInfo(entry.opencodeSessionId)
        : null;
      const state = active?.type ?? info?.outcome ?? (info ? "idle" : "unknown");
      return {
        claudeSessionId: entry.claudeSessionId,
        shortId: entry.claudeSessionId.slice(0, 8),
        title: info?.title ?? entry.title,
        projectPath: entry.projectPath,
        opencodeSessionId: entry.opencodeSessionId,
        serverUrl: entry.serverUrl,
        dispatchedAt: entry.dispatchedAt,
        state,
        tokensInput: info?.tokens?.input,
        tokensOutput: info?.tokens?.output,
        attachCommand: `opencode -s ${entry.opencodeSessionId}`,
      };
    })
  );

  return {
    serverUrl: client?.serverUrl ?? options.serverUrl ?? userConfig.defaultServerUrl ?? "",
    total: items.length,
    running: items.filter((i) => i.state === "running" || i.state === "busy").length,
    succeeded: items.filter((i) => i.state === "succeeded").length,
    failed: items.filter((i) => i.state === "failed" || i.state === "error").length,
    other: items.filter(
      (i) => !["running", "busy", "succeeded", "failed", "error"].includes(i.state)
    ).length,
    items,
  };
}
