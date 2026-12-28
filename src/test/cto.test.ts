import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import {
  DeterministicSummarizer,
  compressSession,
  exportSession,
  getResumeStatus,
  listSessions,
  parseModelSpec,
  parseSession,
  parseSinceDuration,
  redactSecrets,
  resolveSession,
  resumeSessions,
  writeCtoConfig,
  type CompressedSession,
  type ContextSummarizer,
  type OpenCodeSessionClient,
  type SemanticSummary,
} from "../index.js";

function jsonl(records: unknown[]): string {
  return records.map((r) => JSON.stringify(r)).join("\n") + "\n";
}

describe("cto end-to-end pipeline", () => {
  let rootDir = "";
  let claudeDir = "";
  let workspaceDir = "";
  const sessionId = "11112222-3333-4444-5555-666677778888";

  before(async () => {
    rootDir = await mkdtemp(join(tmpdir(), "cto-test-"));
    claudeDir = join(rootDir, "claude");
    workspaceDir = join(rootDir, "demo-app");
    const encodedProject = "-tmp-demo-app";
    const projectDir = join(claudeDir, "projects", encodedProject);
    const sessionDir = join(projectDir, sessionId);

    await mkdir(workspaceDir, { recursive: true });
    await mkdir(join(claudeDir, "sessions"), { recursive: true });
    await mkdir(join(projectDir, "memory"), { recursive: true });
    await mkdir(join(sessionDir, "subagents", "workflows", "wf_alpha"), { recursive: true });
    await mkdir(join(sessionDir, "workflows"), { recursive: true });

    // Workspace file
    await writeFile(join(workspaceDir, "index.ts"), "export const ok = true;\n", "utf8");

    // Session registry
    await writeFile(
      join(claudeDir, "sessions", "9999.json"),
      JSON.stringify({
        pid: 9999,
        sessionId,
        cwd: workspaceDir,
        name: "Demo SaaS Migration",
        status: "idle",
        startedAt: Date.now() - 60_000,
        updatedAt: Date.now(),
      }),
      "utf8"
    );

    // History
    await writeFile(
      join(claudeDir, "history.jsonl"),
      jsonl([
        {
          sessionId,
          project: workspaceDir,
          display: "Migrate billing module and fix workflow nodes",
          timestamp: Date.now(),
        },
      ]),
      "utf8"
    );

    // Project memory
    await writeFile(
      join(projectDir, "memory", "MEMORY.md"),
      "# Project Memory\n- Constraint: Zero external runtime dependencies.\n",
      "utf8"
    );

    // Large bash output to verify blob externalization
    const hugeBashOutput = "ERROR: test failed\n" + "trace line detail\n".repeat(120);
    const largeReadOutput = Array.from({ length: 80 }, (_, i) => `const line${i} = ${i};`).join("\n");

    // Main session JSONL (includes wire noise + truncated trailing line)
    const mainRecords: unknown[] = [
      { type: "mode", mode: "auto" },
      { type: "api-request-blob", payload: "x".repeat(5000) },
      { type: "atis-latch", value: true },
      {
        type: "attachment",
        attachment: {
          type: "environment",
          snapshot: { workingDirectory: workspaceDir, isGitRepo: false },
        },
      },
      {
        type: "user",
        timestamp: "2026-12-28T01:00:00.000Z",
        message: {
          role: "user",
          content:
            "Requirement: Keep all modules self-contained. Migrate billing and dispatch parallel fixes.",
        },
      },
      {
        type: "assistant",
        timestamp: "2026-12-28T01:00:05.000Z",
        message: {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "", signature: "opaque" },
            { type: "text", text: "Reading billing file and editing config." },
            {
              type: "tool_use",
              id: "toolu_read_1",
              name: "Read",
              input: { file_path: join(workspaceDir, "billing.ts") },
            },
            {
              type: "tool_use",
              id: "toolu_edit_1",
              name: "Edit",
              input: {
                file_path: join(workspaceDir, "index.ts"),
                old_string: "ok = false",
                new_string: "ok = true",
              },
            },
            {
              type: "tool_use",
              id: "toolu_bash_1",
              name: "Bash",
              input: { command: "pnpm test billing", description: "Run billing tests" },
            },
            {
              type: "tool_use",
              id: "toolu_agent_1",
              name: "Agent",
              input: { description: "Audit auth routes", prompt: "Inspect auth" },
            },
          ],
        },
      },
      {
        type: "user",
        timestamp: "2026-12-28T01:00:06.000Z",
        message: {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "toolu_read_1", content: largeReadOutput },
            { type: "tool_result", tool_use_id: "toolu_edit_1", content: "File edited" },
            {
              type: "tool_result",
              tool_use_id: "toolu_bash_1",
              is_error: true,
              content: hugeBashOutput,
            },
            { type: "tool_result", tool_use_id: "toolu_agent_1", content: "Subagent done" },
          ],
        },
      },
      {
        type: "assistant",
        timestamp: "2026-12-28T01:00:20.000Z",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Decision: Split remaining fixes into workflow wf_alpha." }],
        },
      },
    ];
    await writeFile(
      join(projectDir, `${sessionId}.jsonl`),
      jsonl(mainRecords) + "{\"truncated\": true\n",
      "utf8"
    );

    // Standalone subagent (interrupted)
    await writeFile(
      join(sessionDir, "subagents", "agent-stand01.meta.json"),
      JSON.stringify({
        agentType: "general-purpose",
        description: "Audit auth routes",
        toolUseId: "toolu_agent_1",
        finished: false,
      }),
      "utf8"
    );
    await writeFile(
      join(sessionDir, "subagents", "agent-stand01.jsonl"),
      jsonl([
        {
          type: "user",
          timestamp: "2026-12-28T01:00:07.000Z",
          message: { role: "user", content: "Inspect auth routes for token leaks." },
        },
        {
          type: "assistant",
          timestamp: "2026-12-28T01:00:08.000Z",
          message: {
            role: "assistant",
            content: [
              {
                type: "tool_use",
                id: "toolu_sub_bash",
                name: "Bash",
                input: { command: "grep -rn token src/" },
              },
            ],
          },
        },
      ]),
      "utf8"
    );

    // Multi-phase workflow with 1 completed node and 1 failed node
    await writeFile(
      join(sessionDir, "workflows", "wf_alpha.json"),
      JSON.stringify({
        runId: "wf_alpha",
        workflowName: "billing-fixes",
        status: "failed",
        timestamp: "2026-12-28T01:01:00.000Z",
        durationMs: 12400,
        defaultModel: "claude-opus-5-5",
        phases: [{ title: "Implement", detail: "Two disjoint fix agents" }],
        script: "export const meta = { name: 'billing-fixes', description: 'Fix billing & media' };",
      }),
      "utf8"
    );
    await writeFile(
      join(sessionDir, "subagents", "workflows", "wf_alpha", "journal.jsonl"),
      jsonl([
        { type: "launched" },
        { type: "started", key: "k1", agentId: "nodeok01", label: "fix:docs", phase: "Implement" },
        { type: "started", key: "k2", agentId: "nodefail02", label: "fix:billing", phase: "Implement" },
        {
          type: "result",
          key: "k1",
          agentId: "nodeok01",
          result: { status: "done", summary: "Docs aligned with implementation" },
        },
        { type: "failed", key: "k2", agentId: "nodefail02", marksFollowers: true },
      ]),
      "utf8"
    );
    await writeFile(
      join(sessionDir, "subagents", "workflows", "wf_alpha", "agent-nodefail02.meta.json"),
      JSON.stringify({
        agentType: "workflow-subagent",
        description: "fix:billing",
        workflowPhase: "Implement",
        model: "claude-opus-5-5",
      }),
      "utf8"
    );
    await writeFile(
      join(sessionDir, "subagents", "workflows", "wf_alpha", "agent-nodefail02.jsonl"),
      jsonl([
        {
          type: "user",
          timestamp: "2026-12-28T01:01:02.000Z",
          message: { role: "user", content: "Fix billing state machine in src/billing.ts" },
        },
        {
          type: "assistant",
          timestamp: "2026-12-28T01:01:05.000Z",
          message: {
            role: "assistant",
            content: [
              {
                type: "tool_use",
                id: "toolu_wf_write",
                name: "Write",
                input: { file_path: join(workspaceDir, "billing.ts"), content: "export const fixed = true;" },
              },
            ],
          },
        },
      ]),
      "utf8"
    );
  });

  after(async () => {
    if (rootDir) await rm(rootDir, { recursive: true, force: true });
  });

  it("discovers sessions and resolves prefix IDs", async () => {
    const sessions = await listSessions({ claudeDir });
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0]!.shortId, "11112222");
    assert.equal(sessions[0]!.title, "Demo SaaS Migration");
    assert.equal(sessions[0]!.workflowCount, 1);
    assert.equal(sessions[0]!.subagentCount, 1);
    assert.equal(sessions[0]!.hasFailedWorkflowNode, true);

    const resolved = await resolveSession("11112222", { claudeDir });
    assert.equal(resolved.sessionId, sessionId);
  });

  it("parses, compresses, and handles malformed trailing JSONL lines", async () => {
    const summary = await resolveSession("11112222", { claudeDir });
    const extracted = await parseSession(summary);

    assert.equal(extracted.malformedLines, 1);
    assert.equal(extracted.droppedNoiseRecords, 4);
    assert.equal(extracted.workflows.length, 1);
    assert.equal(extracted.workflows[0]!.nodes.length, 2);
    assert.equal(extracted.memories.length, 1);

    const compressed = compressSession(extracted, { maxInlineToolChars: 300 });
    assert.equal(compressed.stats.collapsedReadCount, 1);
    assert.ok(compressed.blobs.length >= 1, "expected large bash output to be externalized to blob");
    assert.ok(compressed.stats.reductionRatio > 0.3);
  });

  it("produces dispatchable tasks for failed workflow nodes and interrupted subagents", async () => {
    const summary = await resolveSession("11112222", { claudeDir });
    const compressed = compressSession(await parseSession(summary));
    const semantic = await new DeterministicSummarizer().summarize(compressed);

    assert.equal(semantic.summarizerName, "deterministic");
    assert.equal(semantic.dispatchableTasks.length, 2);
    assert.ok(semantic.dispatchableTasks.some((t) => t.agentId === "nodefail02" && t.status === "failed"));
    assert.ok(semantic.dispatchableTasks.some((t) => t.agentId === "stand01" && t.status === "interrupted"));
  });

  it("supports custom ContextSummarizer injection via mock", async () => {
    const mockSummarizer: ContextSummarizer = {
      name: "mock-llm-v1",
      async summarize(_input: CompressedSession): Promise<SemanticSummary> {
        return {
          summarizerName: "mock-llm-v1",
          objective: "Mock objective from injected summarizer",
          currentState: "Mock current state",
          interruptionDiagnosis: "Mock quota stop",
          keyDecisions: ["Mock decision 1"],
          stages: [],
          dispatchableTasks: [],
          nextSteps: ["Mock next step"],
        };
      },
    };

    const outDir = join(rootDir, "out-mock");
    const result = await exportSession({
      sessionId: "11112222",
      claudeDir,
      outputRoot: outDir,
      summarizer: mockSummarizer,
    });

    assert.equal(result.manifest.generator.summarizer, "mock-llm-v1");
    const handoff = await readFile(result.handoffPath, "utf8");
    assert.match(handoff, /Mock objective from injected summarizer/);
    assert.ok(result.skillPath && existsSync(result.skillPath));
    assert.ok(existsSync(join(outDir, "index.json")));
  });

  it("exports complete L0/L1/L2 bundle and .cto/SKILL.md via CLI", async () => {
    const cliPath = join(process.cwd(), "dist", "cli", "index.js");
    const customCwd = join(rootDir, "caller-cwd");
    await mkdir(customCwd, { recursive: true });

    const listOut = execFileSync(
      process.execPath,
      [cliPath, "list", "--claude-dir", claudeDir, "--json"],
      { encoding: "utf8" }
    );
    const listed = JSON.parse(listOut) as Array<{ shortId: string }>;
    assert.equal(listed.length, 1);

    const exportOut = execFileSync(
      process.execPath,
      [cliPath, "export", "11112222", "--claude-dir", claudeDir, "--json"],
      { cwd: customCwd, encoding: "utf8" }
    );
    const exported = JSON.parse(exportOut) as {
      bundleDir: string;
      handoffPath: string;
      skillPath: string;
    };

    assert.equal(exported.skillPath, join(await realpath(customCwd), ".cto", "SKILL.md"));
    assert.ok(existsSync(exported.skillPath));
    assert.ok(existsSync(exported.handoffPath));
    assert.ok(existsSync(join(exported.bundleDir, "manifest.json")));
    assert.ok(existsSync(join(exported.bundleDir, "context", "timeline.md")));
    assert.ok(existsSync(join(exported.bundleDir, "context", "files.md")));
    assert.ok(existsSync(join(exported.bundleDir, "context", "memory.md")));
    assert.ok(existsSync(join(exported.bundleDir, "context", "workflows", "wf_alpha.md")));
    assert.ok(existsSync(join(exported.bundleDir, "context", "subagents", "agent_nodefail02.md")));
    assert.ok(existsSync(join(exported.bundleDir, "context", "subagents", "agent_stand01.md")));
    assert.ok(existsSync(join(exported.bundleDir, "raw", "main.cleaned.jsonl")));
    assert.ok(existsSync(join(exported.bundleDir, "raw", "agents", "agent_nodefail02.jsonl")));

    const promptOut = execFileSync(process.execPath, [cliPath, "prompt", exported.bundleDir], {
      encoding: "utf8",
    });
    assert.match(promptOut, /SKILL\.md/);
    assert.match(promptOut, /HANDOFF\.md/);
  });

  it("resumes sessions via OpenCode client with dry-run, in-place export, and dedupe guard", async () => {
    assert.deepEqual(parseModelSpec("openai/gpt-5#high"), {
      providerID: "openai",
      id: "gpt-5",
      variant: "high",
    });
    assert.ok(parseSinceDuration("24h", 100_000_000) === 100_000_000 - 86_400_000);

    const createdCalls: Array<{ directory: string; title: string }> = [];
    const promptedCalls: Array<{ sessionID: string; text: string }> = [];
    let seq = 0;
    const mockClient: OpenCodeSessionClient = {
      serverUrl: "http://127.0.0.1:55183",
      async createSession(input) {
        createdCalls.push({ directory: input.directory, title: input.title });
        return { id: `ses_mock_${++seq}` };
      },
      async sendPrompt(input) {
        promptedCalls.push({ sessionID: input.sessionID, text: input.text });
      },
    };

    // 1. Dry run must not write .cto or call client
    const dry = await resumeSessions({
      claudeDir,
      failedOnly: true,
      since: "24h",
      dryRun: true,
      client: mockClient,
    });
    assert.equal(dry.dryRun, true);
    assert.equal(dry.totalMatched, 1);
    assert.equal(dry.items[0]!.status, "dry_run");
    assert.equal(createdCalls.length, 0);
    assert.equal(existsSync(join(workspaceDir, ".cto")), false);

    // 2. Real resume exports into <project>/.cto and dispatches master agent
    const res = await resumeSessions({
      claudeDir,
      failedOnly: true,
      since: "24h",
      extraInstruction: "Prioritize billing tests first.",
      client: mockClient,
    });
    assert.equal(res.dispatched, 1);
    assert.equal(res.items[0]!.status, "dispatched");
    assert.equal(res.items[0]!.opencodeSessionId, "ses_mock_1");
    assert.equal(createdCalls.length, 1);
    assert.equal(createdCalls[0]!.directory, workspaceDir);
    assert.equal(promptedCalls.length, 1);
    assert.match(promptedCalls[0]!.text, /HANDOFF\.md/);
    assert.match(promptedCalls[0]!.text, /SKILL\.md/);
    assert.match(promptedCalls[0]!.text, /Prioritize billing tests first\./);
    assert.ok(existsSync(join(workspaceDir, ".cto", "SKILL.md")));

    // 3. Second resume without --force skips already-dispatched session
    const dup = await resumeSessions({
      claudeDir,
      failedOnly: true,
      client: mockClient,
    });
    assert.equal(dup.dispatched, 0);
    assert.equal(dup.skipped, 1);
    assert.equal(dup.items[0]!.status, "skipped_already_dispatched");
    assert.equal(dup.items[0]!.opencodeSessionId, "ses_mock_1");
    assert.equal(createdCalls.length, 1);

    // 4. --force creates a fresh OpenCode session
    const forced = await resumeSessions({
      claudeDir,
      failedOnly: true,
      force: true,
      client: mockClient,
    });
    assert.equal(forced.dispatched, 1);
    assert.equal(forced.items[0]!.opencodeSessionId, "ses_mock_2");
    assert.equal(createdCalls.length, 2);
  });

  it("redacts secrets/tokens during export while preserving placeholders", async () => {
    const sample = [
      "Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abc123def456",
      "OPENAI_API_KEY=sk-proj-1234567890abcdefghijklmnop",
      "GITHUB_TOKEN=ghp_1234567890abcdefghijklmnop",
      "DB_URL=https://admin:superSecretPass99@db.example.com/app",
      "API_KEY=<your-api-key>",
    ].join("\n");
    const res = redactSecrets(sample);
    assert.ok(res.count >= 4);
    assert.doesNotMatch(res.text, /sk-proj-1234567890/);
    assert.doesNotMatch(res.text, /ghp_1234567890/);
    assert.doesNotMatch(res.text, /superSecretPass99/);
    assert.doesNotMatch(res.text, /eyJhbGciOiJIUzI1NiJ9/);
    assert.match(res.text, /API_KEY=<your-api-key>/);
  });

  it("coalesces retried workflow nodes by logical key and detects tail API errors", async () => {
    const retrySid = "aaaa1111-2222-3333-4444-555566667777";
    const apiErrSid = "bbbb1111-2222-3333-4444-555566667777";
    const projDir = join(claudeDir, "projects", "-tmp-demo-app");
    const retryWfDir = join(projDir, retrySid, "subagents", "workflows", "wf_retry");
    await mkdir(retryWfDir, { recursive: true });

    await writeFile(
      join(projDir, `${retrySid}.jsonl`),
      jsonl([
        {
          type: "user",
          timestamp: "2026-12-28T02:00:00.000Z",
          message: { role: "user", content: "Run review workflow" },
        },
        {
          type: "assistant",
          timestamp: "2026-12-28T02:05:00.000Z",
          message: { role: "assistant", content: [{ type: "text", text: "All nodes succeeded after retry." }] },
        },
      ]),
      "utf8"
    );
    await writeFile(
      join(retryWfDir, "journal.jsonl"),
      jsonl([
        { type: "launched" },
        { type: "started", key: "v2:billing", agentId: "attempt1", label: "review:billing", phase: "Review" },
        { type: "failed", key: "v2:billing", agentId: "attempt1" },
        { type: "started", key: "v2:billing", agentId: "attempt2", label: "review:billing", phase: "Review" },
        { type: "result", key: "v2:billing", agentId: "attempt2", result: { ok: true } },
      ]),
      "utf8"
    );

    await writeFile(
      join(projDir, `${apiErrSid}.jsonl`),
      jsonl([
        {
          type: "user",
          timestamp: "2026-12-28T02:10:00.000Z",
          message: { role: "user", content: "Continue implementation" },
        },
        {
          type: "assistant",
          timestamp: "2026-12-28T02:10:05.000Z",
          message: {
            role: "assistant",
            content: [{ type: "text", text: "API Error: 403 余额和订阅额度均不足，请充值后再使用" }],
          },
        },
      ]),
      "utf8"
    );

    const retrySummary = await resolveSession("aaaa1111", { claudeDir });
    assert.equal(retrySummary.hasFailedWorkflowNode, false);
    assert.equal(retrySummary.hasApiError, false);
    const parsedRetry = await parseSession(retrySummary);
    assert.equal(parsedRetry.workflows[0]!.nodes.length, 1);
    assert.equal(parsedRetry.workflows[0]!.nodes[0]!.status, "completed");
    assert.equal(parsedRetry.workflows[0]!.nodes[0]!.attempts, 2);

    const failedList = await listSessions({ claudeDir, failedOnly: true });
    assert.ok(failedList.some((s) => s.shortId === "bbbb1111" && s.hasApiError));
    assert.ok(!failedList.some((s) => s.shortId === "aaaa1111"));
  });

  it("uses saved defaultModel from config and aggregates live status", async () => {
    const prevCfgEnv = process.env.CTO_CONFIG_PATH;
    const cfgPath = join(rootDir, "cto-config.json");
    process.env.CTO_CONFIG_PATH = cfgPath;
    try {
      await writeCtoConfig({ defaultModel: "openai/gpt-5" });
      const modelsUsed: unknown[] = [];
      const mockClient: OpenCodeSessionClient = {
        serverUrl: "http://127.0.0.1:55183",
        async createSession(input) {
          modelsUsed.push(input.model);
          return { id: "ses_status_1" };
        },
        async sendPrompt() {},
        async getActiveSessions() {
          return { ses_status_1: { type: "running" } };
        },
        async getSessionInfo(sid) {
          return {
            id: sid,
            title: "[CTO] Demo",
            outcome: undefined,
            isActive: true,
            tokens: { input: 1200, output: 300 },
          };
        },
      };

      const statusOut = join(rootDir, "status-cto");
      await resumeSessions({
        sessionIds: ["11112222"],
        claudeDir,
        outputRoot: statusOut,
        force: true,
        client: mockClient,
      });
      assert.deepEqual(modelsUsed[0], { providerID: "openai", id: "gpt-5" });

      const report = await getResumeStatus({ outputRoots: [statusOut], client: mockClient });
      assert.equal(report.total, 1);
      assert.equal(report.running, 1);
      assert.equal(report.items[0]!.opencodeSessionId, "ses_status_1");
      assert.equal(report.items[0]!.tokensInput, 1200);
    } finally {
      if (prevCfgEnv === undefined) delete process.env.CTO_CONFIG_PATH;
      else process.env.CTO_CONFIG_PATH = prevCfgEnv;
    }
  });

  it("exports prompt directly from sessionId and serves agent-friendly skill output", async () => {
    const cliPath = join(process.cwd(), "dist", "cli", "index.js");
    const promptOutDir = join(rootDir, "prompt-out");
    const savedPromptFile = join(rootDir, "saved-prompt.md");

    const promptJsonRaw = execFileSync(
      process.execPath,
      [
        cliPath,
        "prompt",
        "11112222",
        "--claude-dir",
        claudeDir,
        "-o",
        promptOutDir,
        "--lang",
        "zh",
        "-m",
        "Focus on billing tests",
        "--save",
        savedPromptFile,
        "--json",
      ],
      { encoding: "utf8" }
    );
    const parsed = JSON.parse(promptJsonRaw) as {
      exported: boolean;
      promptPath: string;
      savedTo: string;
      prompt: string;
    };
    assert.equal(parsed.exported, true);
    assert.ok(existsSync(parsed.promptPath));
    assert.ok(existsSync(savedPromptFile));
    assert.match(parsed.prompt, /HANDOFF\.md/);
    assert.match(parsed.prompt, /Focus on billing tests/);

    const skillJsonRaw = execFileSync(process.execPath, [cliPath, "skills", "--json"], {
      encoding: "utf8",
    });
    const skillManifest = JSON.parse(skillJsonRaw) as { name: string; commands: unknown[] };
    assert.equal(skillManifest.name, "cto");
    assert.ok(skillManifest.commands.length >= 7);
  });
});
