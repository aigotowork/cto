#!/usr/bin/env node
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { compressSession } from "../compressor/compressor.js";
import {
  CONFIG_KEYS,
  readCtoConfig,
  resolveConfigPath,
  writeCtoConfig,
  type CtoUserConfig,
} from "../config/config.js";
import { listSessions, resolveSession } from "../discovery/scanner.js";
import { getResumeStatus, resumeSessions } from "../dispatcher/opencode.js";
import type { BundleManifest } from "../domain/types.js";
import { exportSession } from "../exporter/exporter.js";
import {
  getAgentSkillManifest,
  renderAgentSkillGuide,
  renderHandoffPrompt,
} from "../exporter/renderers.js";
import { parseSession } from "../parser/session-parser.js";

const VERSION = "1.0.0";

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

function pad(text: string, width: number): string {
  if (text.length >= width) return text.slice(0, width - 1) + "…";
  return text + " ".repeat(width - text.length);
}

function printHelp(): void {
  console.log(`cto v${VERSION} — Claude Code Session Normalizer & Universal Agent Handoff CLI

What CTO does:
  Normalizes raw Claude Code (~/.claude/) transcripts, subagents, multi-phase workflows,
  and project memory into a compact, secret-redacted 3-tier Context Bundle (zero API calls):
    L0: HANDOFF.md, PROMPT.md, manifest.json  (3–10 KB executive entry — read first)
    L1: context/{timeline,files,memory,workflows/*,subagents/*}.md  (drill down selectively)
    L2: raw/{main.cleaned.jsonl,agents/*.jsonl,blobs/*.txt}  (grep/slice on demand)

  Works with ANY coding agent (Codex, Cursor, Windsurf, Aider, OpenCode, Claude Code).
  Run "cto skill" (or "cto skill --json") for the full agent operational guide.

Usage:
  cto list [options]
  cto inspect <sessionId> [options]
  cto export [sessionId] [options]
  cto prompt [sessionId|bundleDir] [options]
  cto resume [sessionId...] [options]
  cto status [options]
  cto config [get|set|unset|path] [key] [value]
  cto skill [show|install <dir>] [--json]

Commands:
  list       Discover Claude Code sessions in ~/.claude (! = failed workflow, * = API/quota error)
  inspect    Show turns, modified files, workflows, subagents, and compression ratio
  export     Export a 3-tier Context Bundle into <dir> (default: ./.cto) + SKILL.md + PROMPT.md
  prompt     Generate a ready-to-paste handoff prompt for ANY agent (accepts sessionId, --latest, or bundleDir)
  resume     (OpenCode) Export into each project's .cto/ and dispatch a master agent via @opencode/client
  status     (OpenCode) Inspect live status and token usage of dispatched resume sessions
  config     Manage defaults (~/.config/cto/config.json): defaultModel, defaultAgent, defaultServerUrl
  skill      Print or install the CTO Agent Skill & capability guide (alias: skills)

Options:
  -o, --output <dir>      Output root directory (export: <cwd>/.cto; prompt/resume: <project>/.cto)
  --claude-dir <dir>      Override Claude data directory (default: ~/.claude)
  -p, --project <substr>  Filter sessions by project name or path
  -n, --limit <count>     Limit results (list default: 20)
  --latest                Select the most recently updated matching session
  --failed-only           Select sessions with unrecovered workflow failures or API/quota errors
  --since <dur|date>      Filter resume sessions updated within duration (e.g. 24h, 7d) or ISO date
  --lang <en|zh>          Prompt language for "cto prompt" (default: en)
  --save <file>           Write generated handoff prompt to a file (for "cto prompt")
  --agent <name>          OpenCode agent name for resumed session
  --model <spec>          OpenCode model (provider/model or provider/model#variant)
  --server <url>          Connect to an explicit OpenCode server URL instead of local service
  -m, --message <text>    Extra instruction appended to the handoff/resume prompt
  --dry-run               Preview resume targets without exporting or dispatching
  --force                 Re-dispatch even if already recorded in .cto/index.json
  --slug <name>           Custom bundle folder name under output root (export/prompt)
  --no-raw                Skip L2 raw cleaned streams and blobs
  --no-skill              Skip writing SKILL.md into output root
  --no-redact             Disable automatic secret/token redaction on export
  --json                  Output machine-readable JSON
  -v, --version           Print version
  -h, --help              Show this help

Quick examples:
  cto list --failed-only
  cto prompt --latest --lang zh                # export & print prompt for Codex / Cursor / any agent
  cto prompt d7f5d26f --save ./handoff.md      # export & save prompt to file
  cto resume --failed-only --since 24h         # auto-dispatch to OpenCode
  cto skill                                    # print full agent skill guide
`);
}

interface ParsedArgs {
  command: string;
  positionals: string[];
  flags: Record<string, string | boolean>;
}

function parseArgs(argv: string[]): ParsedArgs {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};
  const valueFlags = new Set([
    "-o",
    "--output",
    "--claude-dir",
    "-p",
    "--project",
    "-n",
    "--limit",
    "--slug",
    "--since",
    "--lang",
    "--save",
    "--agent",
    "--model",
    "--server",
    "-m",
    "--message",
  ]);

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (valueFlags.has(arg)) {
      const next = argv[i + 1];
      if (!next || next.startsWith("-")) {
        throw new Error(`Missing value for flag ${arg}`);
      }
      flags[arg] = next;
      i++;
      continue;
    }
    if (arg.startsWith("-")) {
      flags[arg] = true;
      continue;
    }
    positionals.push(arg);
  }

  const command = positionals[0] ?? "help";
  return { command, positionals: positionals.slice(1), flags };
}

function getStringFlag(flags: Record<string, string | boolean>, ...names: string[]): string | undefined {
  for (const n of names) {
    const v = flags[n];
    if (typeof v === "string") return v;
  }
  return undefined;
}

async function cmdList(flags: Record<string, string | boolean>): Promise<void> {
  const limitRaw = getStringFlag(flags, "-n", "--limit");
  const limit = limitRaw ? Number(limitRaw) : 20;
  const sessions = await listSessions({
    claudeDir: getStringFlag(flags, "--claude-dir"),
    projectFilter: getStringFlag(flags, "-p", "--project"),
    limit: Number.isFinite(limit) && limit > 0 ? limit : 20,
    failedOnly: Boolean(flags["--failed-only"]),
  });

  if (flags["--json"]) {
    console.log(JSON.stringify(sessions, null, 2));
    return;
  }

  if (sessions.length === 0) {
    console.log("No Claude sessions found.");
    return;
  }

  console.log(
    `${pad("ID", 10)} ${pad("PROJECT", 18)} ${pad("SIZE", 8)} ${pad("WF/SUB", 10)} ${pad("UPDATED", 20)} TITLE`
  );
  for (const s of sessions) {
    const flagsTag = `${s.hasFailedWorkflowNode ? "!" : ""}${s.hasApiError ? "*" : ""}`;
    const wfSub = `${s.workflowCount}/${s.subagentCount}${flagsTag}`;
    const updated = s.updatedAt.replace("T", " ").slice(0, 19);
    console.log(
      `${pad(s.shortId, 10)} ${pad(s.projectName, 18)} ${pad(formatBytes(s.sizeBytes), 8)} ${pad(wfSub, 10)} ${pad(updated, 20)} ${s.title}`
    );
  }
}

async function cmdInspect(positionals: string[], flags: Record<string, string | boolean>): Promise<void> {
  const id = positionals[0];
  if (!id) throw new Error("Usage: cto inspect <sessionId>");
  const summary = await resolveSession(id, {
    claudeDir: getStringFlag(flags, "--claude-dir"),
    projectFilter: getStringFlag(flags, "-p", "--project"),
  });
  const extracted = await parseSession(summary);
  const compressed = compressSession(extracted);

  const modifiedFiles = extracted.files.filter((f) => f.edits > 0 || f.writes > 0);
  const report = {
    session: summary,
    workspace: extracted.workspace,
    turns: extracted.turns.length,
    modifiedFiles: modifiedFiles.length,
    readOnlyFiles: extracted.files.length - modifiedFiles.length,
    memories: extracted.memories.map((m) => m.filename),
    workflows: extracted.workflows.map((w) => ({
      runId: w.runId,
      name: w.workflowName,
      status: w.status,
      nodesTotal: w.nodes.length,
      nodesCompleted: w.nodes.filter((n) => n.status === "completed").length,
      nodesFailed: w.nodes.filter((n) => n.status === "failed").length,
    })),
    standaloneSubagents: extracted.subagents
      .filter((s) => s.source === "standalone")
      .map((s) => ({ agentId: s.agentId, label: s.label, status: s.status })),
    compression: compressed.stats,
  };

  if (flags["--json"]) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  console.log(`Session:   ${summary.sessionId}`);
  console.log(`Title:     ${summary.title}`);
  console.log(`Project:   ${summary.projectPath} (${extracted.workspace.isGitRepo ? "git" : "non-git"})`);
  console.log(`Turns:     ${report.turns}`);
  console.log(`Files:     ${report.modifiedFiles} modified, ${report.readOnlyFiles} read-only`);
  console.log(`Memories:  ${report.memories.length > 0 ? report.memories.join(", ") : "none"}`);
  console.log(
    `Compress:  ${formatBytes(compressed.stats.rawTotalBytes)} -> ${formatBytes(compressed.stats.cleanedEventsBytes)} (${(compressed.stats.reductionRatio * 100).toFixed(1)}% reduced)`
  );
  if (report.workflows.length > 0) {
    console.log("Workflows:");
    for (const w of report.workflows) {
      console.log(`  - ${w.runId} [${w.status}] ${w.name} (${w.nodesCompleted}/${w.nodesTotal} completed, ${w.nodesFailed} failed)`);
    }
  }
  if (report.standaloneSubagents.length > 0) {
    console.log("Standalone Subagents:");
    for (const a of report.standaloneSubagents) {
      console.log(`  - ${a.agentId} [${a.status}] ${a.label}`);
    }
  }
}

async function cmdExport(positionals: string[], flags: Record<string, string | boolean>): Promise<void> {
  const claudeDir = getStringFlag(flags, "--claude-dir");
  const projectFilter = getStringFlag(flags, "-p", "--project");
  let targetId = positionals[0];

  if (!targetId) {
    if (!flags["--latest"]) {
      throw new Error("Specify <sessionId> or pass --latest to export the most recent session.");
    }
    const sessions = await listSessions({ claudeDir, projectFilter, limit: 1 });
    if (sessions.length === 0) throw new Error("No matching Claude sessions found.");
    targetId = sessions[0]!.sessionId;
  }

  const result = await exportSession({
    sessionId: targetId,
    claudeDir,
    outputRoot: getStringFlag(flags, "-o", "--output"),
    bundleSlug: getStringFlag(flags, "--slug"),
    includeRaw: !flags["--no-raw"],
    writeSkill: !flags["--no-skill"],
    redact: !flags["--no-redact"],
  });

  if (flags["--json"]) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  const stats = result.manifest.metrics.compression;
  console.log(`Exported bundle: ${result.bundleDir}`);
  console.log(`Handoff (L0):    ${result.handoffPath}`);
  if (result.skillPath) console.log(`Skill:           ${result.skillPath}`);
  console.log(
    `Compression:     ${formatBytes(stats.rawTotalBytes)} -> ${formatBytes(stats.cleanedEventsBytes)} (${(stats.reductionRatio * 100).toFixed(1)}% reduced, ${stats.blobsCount} blobs)`
  );
  if ((result.manifest.metrics.redactedSecretsCount ?? 0) > 0) {
    console.log(`Redacted:        ${result.manifest.metrics.redactedSecretsCount} secret/token occurrence(s) masked`);
  }
  console.log(
    `Workflows/Subs:  ${result.manifest.metrics.workflows} workflow(s), ${result.manifest.metrics.workflowNodesFailedOrIncomplete}/${result.manifest.metrics.workflowNodesTotal} incomplete nodes, ${result.manifest.metrics.standaloneSubagents} standalone subagent(s)`
  );
  console.log("\n--- Handoff Prompt (paste into OpenCode or any agent) ---");
  console.log(result.handoffPrompt);
}

async function cmdResume(positionals: string[], flags: Record<string, string | boolean>): Promise<void> {
  const limitRaw = getStringFlag(flags, "-n", "--limit");
  const limit = limitRaw ? Number(limitRaw) : undefined;

  const result = await resumeSessions({
    sessionIds: positionals.length > 0 ? positionals : undefined,
    claudeDir: getStringFlag(flags, "--claude-dir"),
    projectFilter: getStringFlag(flags, "-p", "--project"),
    failedOnly: Boolean(flags["--failed-only"]),
    latest: Boolean(flags["--latest"]),
    since: getStringFlag(flags, "--since"),
    limit: limit && Number.isFinite(limit) && limit > 0 ? limit : undefined,
    outputRoot: getStringFlag(flags, "-o", "--output"),
    includeRaw: !flags["--no-raw"],
    writeSkill: !flags["--no-skill"],
    agent: getStringFlag(flags, "--agent"),
    model: getStringFlag(flags, "--model"),
    serverUrl: getStringFlag(flags, "--server"),
    extraInstruction: getStringFlag(flags, "-m", "--message"),
    dryRun: Boolean(flags["--dry-run"]),
    force: Boolean(flags["--force"]),
  });

  if (flags["--json"]) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (result.items.length === 0) {
    console.log("No matching Claude sessions to resume.");
    return;
  }

  const mode = result.dryRun ? "DRY-RUN" : "RESUME";
  console.log(
    `[${mode}] matched=${result.totalMatched} dispatched=${result.dispatched} skipped=${result.skipped} errors=${result.errors}`
  );
  console.log(
    `${pad("CLAUDE", 10)} ${pad("STATUS", 26)} ${pad("OPENCODE", 26)} PROJECT / DETAIL`
  );
  for (const item of result.items) {
    const oc = item.opencodeSessionId ?? "—";
    const detail = item.attachCommand
      ? `${item.projectPath}  (${item.attachCommand})`
      : `${item.projectPath}${item.reason ? ` — ${item.reason}` : ""}`;
    console.log(`${pad(item.shortId, 10)} ${pad(item.status, 26)} ${pad(oc, 26)} ${detail}`);
  }
}

async function cmdStatus(flags: Record<string, string | boolean>): Promise<void> {
  const outFlag = getStringFlag(flags, "-o", "--output");
  const report = await getResumeStatus({
    claudeDir: getStringFlag(flags, "--claude-dir"),
    projectFilter: getStringFlag(flags, "-p", "--project"),
    outputRoots: outFlag ? [outFlag] : undefined,
    serverUrl: getStringFlag(flags, "--server"),
  });

  if (flags["--json"]) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  if (report.items.length === 0) {
    console.log("No dispatched OpenCode resume sessions found in .cto/index.json files.");
    return;
  }

  console.log(
    `[STATUS] total=${report.total} running=${report.running} succeeded=${report.succeeded} failed=${report.failed} other=${report.other}`
  );
  console.log(
    `${pad("CLAUDE", 10)} ${pad("STATE", 12)} ${pad("TOKENS(I/O)", 18)} ${pad("OPENCODE", 26)} PROJECT`
  );
  for (const item of report.items) {
    const tok =
      item.tokensInput !== undefined || item.tokensOutput !== undefined
        ? `${item.tokensInput ?? 0}/${item.tokensOutput ?? 0}`
        : "—";
    console.log(
      `${pad(item.shortId, 10)} ${pad(item.state, 12)} ${pad(tok, 18)} ${pad(item.opencodeSessionId, 26)} ${item.projectPath}`
    );
  }
}

async function cmdConfig(positionals: string[], flags: Record<string, string | boolean>): Promise<void> {
  const action = positionals[0] ?? "get";
  const key = positionals[1] as keyof CtoUserConfig | undefined;
  const value = positionals[2];

  if (action === "path") {
    console.log(resolveConfigPath());
    return;
  }

  const cfg = await readCtoConfig();
  if (action === "get") {
    if (key) {
      if (!CONFIG_KEYS.includes(key)) {
        throw new Error(`Unknown config key "${key}". Valid keys: ${CONFIG_KEYS.join(", ")}`);
      }
      console.log(cfg[key] ?? "");
      return;
    }
    if (flags["--json"]) {
      console.log(JSON.stringify(cfg, null, 2));
      return;
    }
    console.log(`Config: ${resolveConfigPath()}`);
    for (const k of CONFIG_KEYS) {
      console.log(`  ${k}: ${cfg[k] ?? "(unset)"}`);
    }
    return;
  }

  if (action === "set") {
    if (!key || !value) {
      throw new Error(`Usage: cto config set <${CONFIG_KEYS.join("|")}> <value>`);
    }
    if (!CONFIG_KEYS.includes(key)) {
      throw new Error(`Unknown config key "${key}". Valid keys: ${CONFIG_KEYS.join(", ")}`);
    }
    cfg[key] = value;
    const path = await writeCtoConfig(cfg);
    console.log(`Saved ${key}=${value} to ${path}`);
    return;
  }

  if (action === "unset") {
    if (!key) {
      throw new Error(`Usage: cto config unset <${CONFIG_KEYS.join("|")}>`);
    }
    if (!CONFIG_KEYS.includes(key)) {
      throw new Error(`Unknown config key "${key}". Valid keys: ${CONFIG_KEYS.join(", ")}`);
    }
    delete cfg[key];
    const path = await writeCtoConfig(cfg);
    console.log(`Removed ${key} from ${path}`);
    return;
  }

  throw new Error(`Unknown config subcommand "${action}". Use: get, set, unset, path.`);
}

async function cmdPrompt(positionals: string[], flags: Record<string, string | boolean>): Promise<void> {
  const target = positionals[0];
  const langRaw = getStringFlag(flags, "--lang");
  const lang: "en" | "zh" = langRaw === "zh" ? "zh" : "en";
  const extraInstruction = getStringFlag(flags, "-m", "--message");
  const savePath = getStringFlag(flags, "--save");

  let bundleDir: string;
  let manifest: BundleManifest;
  let exportedNow = false;

  // Mode 1: existing exported bundle directory
  if (target && existsSync(join(resolve(target), "manifest.json"))) {
    bundleDir = resolve(target);
    const manifestRaw = await readFile(join(bundleDir, "manifest.json"), "utf8");
    manifest = JSON.parse(manifestRaw) as BundleManifest;
  } else {
    // Mode 2: resolve sessionId (or --latest / --failed-only / --project), export bundle, then emit prompt
    const claudeDir = getStringFlag(flags, "--claude-dir");
    const projectFilter = getStringFlag(flags, "-p", "--project");
    let sessionSummary;
    if (target) {
      sessionSummary = await resolveSession(target, { claudeDir, projectFilter });
    } else if (flags["--latest"] || flags["--failed-only"] || projectFilter) {
      const sessions = await listSessions({
        claudeDir,
        projectFilter,
        failedOnly: Boolean(flags["--failed-only"]),
        limit: 1,
      });
      if (sessions.length === 0) throw new Error("No matching Claude sessions found.");
      sessionSummary = sessions[0]!;
    } else {
      throw new Error("Usage: cto prompt <sessionId|bundleDir> [--latest] [--lang en|zh] [--save <file>]");
    }

    const explicitOut = getStringFlag(flags, "-o", "--output");
    const defaultOut = existsSync(sessionSummary.projectPath)
      ? join(sessionSummary.projectPath, ".cto")
      : join(process.cwd(), ".cto");
    const result = await exportSession({
      sessionId: sessionSummary.sessionId,
      claudeDir,
      outputRoot: explicitOut ?? defaultOut,
      bundleSlug: getStringFlag(flags, "--slug"),
      includeRaw: !flags["--no-raw"],
      writeSkill: !flags["--no-skill"],
      redact: !flags["--no-redact"],
    });
    bundleDir = result.bundleDir;
    manifest = result.manifest;
    exportedNow = true;
  }

  const prompt = renderHandoffPrompt(bundleDir, manifest, { lang, extraInstruction });
  if (savePath) {
    const fullSave = resolve(savePath);
    await mkdir(dirname(fullSave), { recursive: true });
    await writeFile(fullSave, prompt + "\n", "utf8");
  }

  if (flags["--json"]) {
    console.log(
      JSON.stringify(
        {
          bundleDir,
          handoffPath: join(bundleDir, "HANDOFF.md"),
          promptPath: join(bundleDir, "PROMPT.md"),
          savedTo: savePath ? resolve(savePath) : null,
          exported: exportedNow,
          lang,
          prompt,
        },
        null,
        2
      )
    );
    return;
  }

  if (savePath) {
    console.error(`Saved handoff prompt to ${resolve(savePath)}`);
  }
  console.log(prompt);
}

async function cmdSkill(positionals: string[], flags: Record<string, string | boolean>): Promise<void> {
  const action = positionals[0] ?? "show";
  if (flags["--json"]) {
    console.log(JSON.stringify(getAgentSkillManifest(), null, 2));
    return;
  }
  if (action === "show") {
    console.log(renderAgentSkillGuide());
    return;
  }
  if (action === "install") {
    const targetDir = positionals[1];
    if (!targetDir) {
      throw new Error("Usage: cto skill install <targetDir>");
    }
    const fullDir = resolve(targetDir);
    await mkdir(fullDir, { recursive: true });
    const outPath = join(fullDir, "SKILL.md");
    await writeFile(outPath, renderAgentSkillGuide(), "utf8");
    console.log(`Installed CTO skill to ${outPath}`);
    return;
  }
  throw new Error(`Unknown skill subcommand "${action}". Use: show, install <dir>.`);
}

async function main(): Promise<void> {
  const parsed = parseArgs(process.argv.slice(2));
  if (parsed.flags["-v"] || parsed.flags["--version"]) {
    console.log(VERSION);
    return;
  }
  if (parsed.flags["-h"] || parsed.flags["--help"] || parsed.command === "help") {
    printHelp();
    return;
  }

  switch (parsed.command) {
    case "list":
      await cmdList(parsed.flags);
      break;
    case "inspect":
      await cmdInspect(parsed.positionals, parsed.flags);
      break;
    case "export":
      await cmdExport(parsed.positionals, parsed.flags);
      break;
    case "resume":
      await cmdResume(parsed.positionals, parsed.flags);
      break;
    case "status":
      await cmdStatus(parsed.flags);
      break;
    case "config":
      await cmdConfig(parsed.positionals, parsed.flags);
      break;
    case "prompt":
      await cmdPrompt(parsed.positionals, parsed.flags);
      break;
    case "skill":
    case "skills":
      await cmdSkill(parsed.positionals, parsed.flags);
      break;
    default:
      throw new Error(`Unknown command: ${parsed.command}. Run "cto --help" for usage.`);
  }
}

main().catch((err: unknown) => {
  const msg = err instanceof Error ? err.message : String(err);
  console.error(`cto error: ${msg}`);
  process.exit(1);
});
