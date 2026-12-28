import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { compressSession } from "../compressor/compressor.js";
import { resolveSession } from "../discovery/scanner.js";
import type {
  BundleManifest,
  CtoIndexEntry,
  CtoIndexFile,
  ExportOptions,
  ExportResult,
  OpenCodeDispatchRecord,
} from "../domain/types.js";
import { parseSession } from "../parser/session-parser.js";
import { redactSecrets } from "../security/redact.js";
import { DeterministicSummarizer } from "../summarizer/deterministic.js";
import {
  renderCtoSkillMarkdown,
  renderFilesMarkdown,
  renderHandoffMarkdown,
  renderHandoffPrompt,
  renderMemoryMarkdown,
  renderSubagentMarkdown,
  renderTimelineMarkdown,
  renderWorkflowMarkdown,
} from "./renderers.js";

const CTO_VERSION = "1.0.0";

function sanitizeSlug(input: string): string {
  return input
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64) || "session";
}

export async function readCtoIndex(outputRoot: string): Promise<CtoIndexFile | null> {
  const indexPath = join(outputRoot, "index.json");
  if (!existsSync(indexPath)) return null;
  try {
    const raw = JSON.parse(await readFile(indexPath, "utf8")) as Partial<CtoIndexFile>;
    if (!Array.isArray(raw.bundles)) return null;
    return {
      schemaVersion: "1.0",
      updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : new Date().toISOString(),
      skill: typeof raw.skill === "string" ? raw.skill : null,
      bundles: raw.bundles,
    };
  } catch {
    return null;
  }
}

export async function recordOpenCodeDispatch(
  outputRoot: string,
  claudeSessionId: string,
  dispatch: OpenCodeDispatchRecord
): Promise<void> {
  const existing = await readCtoIndex(outputRoot);
  if (!existing) return;
  const updatedBundles = existing.bundles.map((entry) =>
    entry.sessionId === claudeSessionId ? { ...entry, dispatch } : entry
  );
  const nextDoc: CtoIndexFile = {
    ...existing,
    updatedAt: dispatch.dispatchedAt,
    bundles: updatedBundles,
  };
  await writeFile(join(outputRoot, "index.json"), JSON.stringify(nextDoc, null, 2) + "\n", "utf8");
}

async function updateCtoIndex(
  outputRoot: string,
  slug: string,
  manifest: BundleManifest,
  hasSkill: boolean
): Promise<void> {
  const indexPath = join(outputRoot, "index.json");
  const existing = await readCtoIndex(outputRoot);
  const entries: CtoIndexEntry[] = existing?.bundles ?? [];
  const prevMatch = entries.find(
    (e) => e.sessionId === manifest.session.sessionId || e.slug === slug
  );

  const nextEntry: CtoIndexEntry = {
    slug,
    sessionId: manifest.session.sessionId,
    title: manifest.session.title,
    projectPath: manifest.session.projectPath,
    generatedAt: manifest.generatedAt,
    handoffPath: `${slug}/HANDOFF.md`,
    manifestPath: `${slug}/manifest.json`,
    dispatch: prevMatch?.dispatch,
  };

  const filtered = entries.filter((e) => e.slug !== slug && e.sessionId !== manifest.session.sessionId);
  filtered.unshift(nextEntry);

  const indexDoc: CtoIndexFile = {
    schemaVersion: "1.0",
    updatedAt: manifest.generatedAt,
    skill: hasSkill ? "SKILL.md" : null,
    bundles: filtered,
  };
  await writeFile(indexPath, JSON.stringify(indexDoc, null, 2) + "\n", "utf8");
}

export async function exportSession(options: ExportOptions): Promise<ExportResult> {
  const includeRaw = options.includeRaw ?? true;
  const writeSkill = options.writeSkill ?? true;
  const shouldRedact = options.redact ?? true;
  const summarizer = options.summarizer ?? new DeterministicSummarizer();
  const outputRoot = resolve(options.outputRoot ?? join(process.cwd(), ".cto"));

  const sessionSummary = await resolveSession(options.sessionId, {
    claudeDir: options.claudeDir,
  });
  const extracted = await parseSession(sessionSummary);
  const compressed = compressSession(extracted, {
    maxInlineToolChars: options.maxInlineToolChars,
  });
  const semanticSummary = await summarizer.summarize(compressed);

  const slug =
    options.bundleSlug ??
    sanitizeSlug(`${sessionSummary.projectName}-${sessionSummary.shortId}`);
  const bundleDir = join(outputRoot, slug);

  // Clean previous export of the same bundle slug for a deterministic state
  await rm(bundleDir, { recursive: true, force: true });
  await mkdir(join(bundleDir, "context"), { recursive: true });
  if (extracted.workflows.length > 0) {
    await mkdir(join(bundleDir, "context", "workflows"), { recursive: true });
  }
  if (extracted.subagents.length > 0) {
    await mkdir(join(bundleDir, "context", "subagents"), { recursive: true });
  }
  if (includeRaw) {
    await mkdir(join(bundleDir, "raw"), { recursive: true });
    if (extracted.subagents.length > 0) {
      await mkdir(join(bundleDir, "raw", "agents"), { recursive: true });
    }
    if (compressed.blobs.length > 0) {
      await mkdir(join(bundleDir, "raw", "blobs"), { recursive: true });
    }
  }

  const modifiedFilesCount = extracted.files.filter((f) => f.edits > 0 || f.writes > 0).length;
  const workflowNodesTotal = extracted.workflows.reduce((sum, w) => sum + w.nodes.length, 0);
  const workflowNodesFailedOrIncomplete = extracted.workflows.reduce(
    (sum, w) => sum + w.nodes.filter((n) => n.status !== "completed").length,
    0
  );

  const manifest: BundleManifest = {
    schemaVersion: "1.0",
    generatedAt: new Date().toISOString(),
    generator: {
      name: "cto",
      version: CTO_VERSION,
      summarizer: semanticSummary.summarizerName,
    },
    session: {
      sessionId: sessionSummary.sessionId,
      shortId: sessionSummary.shortId,
      title: sessionSummary.title,
      projectPath: sessionSummary.projectPath,
      projectName: sessionSummary.projectName,
      updatedAt: sessionSummary.updatedAt,
      startedAt: sessionSummary.startedAt,
      claudeStatus: sessionSummary.status,
    },
    workspace: extracted.workspace,
    metrics: {
      turns: extracted.turns.length,
      modifiedFiles: modifiedFilesCount,
      readFiles: extracted.files.length - modifiedFilesCount,
      standaloneSubagents: extracted.subagents.filter((s) => s.source === "standalone").length,
      workflows: extracted.workflows.length,
      workflowNodesTotal,
      workflowNodesFailedOrIncomplete,
      malformedLines: extracted.malformedLines,
      compression: compressed.stats,
    },
    files: {
      handoff: "HANDOFF.md",
      prompt: "PROMPT.md",
      manifest: "manifest.json",
      skill: writeSkill ? "../SKILL.md" : "",
      timeline: "context/timeline.md",
      filesIndex: "context/files.md",
      memory: extracted.memories.length > 0 ? "context/memory.md" : undefined,
      workflows: extracted.workflows.map((wf) => ({
        runId: wf.runId,
        name: wf.workflowName,
        status: wf.status,
        path: `context/workflows/${wf.runId}.md`,
      })),
      subagents: extracted.subagents.map((sub) => ({
        agentId: sub.agentId,
        label: sub.label,
        source: sub.source,
        status: sub.status,
        path: `context/subagents/agent_${sub.agentId}.md`,
        rawPath: includeRaw ? `raw/agents/agent_${sub.agentId}.jsonl` : undefined,
      })),
      rawMain: includeRaw ? "raw/main.cleaned.jsonl" : undefined,
      blobsDir: includeRaw && compressed.blobs.length > 0 ? "raw/blobs" : undefined,
    },
  };

  let redactedSecretsCount = 0;
  const sanitize = (content: string): string => {
    if (!shouldRedact) return content;
    const r = redactSecrets(content);
    redactedSecretsCount += r.count;
    return r.text;
  };

  const writes: Array<Promise<void>> = [];

  const handoffPath = join(bundleDir, "HANDOFF.md");
  const promptPath = join(bundleDir, "PROMPT.md");
  const manifestPath = join(bundleDir, "manifest.json");

  const handoffContent = sanitize(renderHandoffMarkdown(compressed, semanticSummary, manifest));
  const handoffPrompt = renderHandoffPrompt(bundleDir, manifest);
  const timelineContent = sanitize(renderTimelineMarkdown(compressed, semanticSummary));
  const filesContent = sanitize(renderFilesMarkdown(compressed));

  writes.push(
    writeFile(handoffPath, handoffContent, "utf8"),
    writeFile(promptPath, handoffPrompt + "\n", "utf8"),
    writeFile(join(bundleDir, "context", "timeline.md"), timelineContent, "utf8"),
    writeFile(join(bundleDir, "context", "files.md"), filesContent, "utf8")
  );

  if (extracted.memories.length > 0) {
    writes.push(
      writeFile(join(bundleDir, "context", "memory.md"), sanitize(renderMemoryMarkdown(compressed)), "utf8")
    );
  }

  for (const wf of extracted.workflows) {
    writes.push(
      writeFile(
        join(bundleDir, "context", "workflows", `${wf.runId}.md`),
        sanitize(renderWorkflowMarkdown(wf)),
        "utf8"
      )
    );
  }

  for (const sub of extracted.subagents) {
    writes.push(
      writeFile(
        join(bundleDir, "context", "subagents", `agent_${sub.agentId}.md`),
        sanitize(renderSubagentMarkdown(sub, includeRaw)),
        "utf8"
      )
    );
  }

  if (includeRaw) {
    const mainLines = sanitize(extracted.cleanedEvents.map((e) => JSON.stringify(e)).join("\n") + "\n");
    writes.push(writeFile(join(bundleDir, "raw", "main.cleaned.jsonl"), mainLines, "utf8"));

    for (const sub of extracted.subagents) {
      const subLines = sanitize(sub.cleanedEvents.map((e) => JSON.stringify(e)).join("\n") + "\n");
      writes.push(
        writeFile(join(bundleDir, "raw", "agents", `agent_${sub.agentId}.jsonl`), subLines, "utf8")
      );
    }

    for (const blob of compressed.blobs) {
      writes.push(
        writeFile(join(bundleDir, "raw", "blobs", `${blob.id}.txt`), sanitize(blob.content), "utf8")
      );
    }
  }

  manifest.metrics.redactedSecretsCount = redactedSecretsCount;
  writes.push(writeFile(manifestPath, JSON.stringify(manifest, null, 2) + "\n", "utf8"));

  let skillPath: string | null = null;
  if (writeSkill) {
    skillPath = join(outputRoot, "SKILL.md");
    writes.push(writeFile(skillPath, renderCtoSkillMarkdown(), "utf8"));
  }

  await Promise.all(writes);
  await updateCtoIndex(outputRoot, slug, manifest, writeSkill);

  return {
    bundleDir,
    outputRoot,
    handoffPath,
    promptPath,
    manifestPath,
    skillPath,
    manifest,
    summary: semanticSummary,
    handoffPrompt,
  };
}
