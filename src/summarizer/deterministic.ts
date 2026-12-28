import type {
  CompressedSession,
  ContextSummarizer,
  DispatchableTask,
  SemanticSummary,
  StageSummary,
} from "../domain/types.js";

function clip(text: string, maxLen: number): string {
  const cleaned = text.replace(/\s+/g, " ").trim();
  if (cleaned.length <= maxLen) return cleaned;
  return cleaned.slice(0, maxLen - 1) + "…";
}

function extractDecisions(texts: string[]): string[] {
  const decisions: string[] = [];
  const patterns = [
    /(?:决定|方案|约束|要求|原则|不允许|必须|确认|结论|采用|架构)[：:]/,
    /(?:Decision|Constraint|Requirement|Architecture|Conclusion|Plan):/i,
  ];
  for (const text of texts) {
    for (const line of text.split("\n")) {
      const trimmed = line.replace(/^[-*#>\s]+/, "").trim();
      if (trimmed.length < 12 || trimmed.length > 240) continue;
      if (patterns.some((p) => p.test(trimmed))) {
        if (!decisions.includes(trimmed)) {
          decisions.push(trimmed);
        }
        if (decisions.length >= 8) return decisions;
      }
    }
  }
  return decisions;
}

export class DeterministicSummarizer implements ContextSummarizer {
  readonly name = "deterministic";

  async summarize(input: CompressedSession): Promise<SemanticSummary> {
    const { extracted } = input;
    const { turns, workflows, subagents, files } = extracted;

    const firstPrompt = turns[0]?.userPrompt ?? extracted.summary.lastPromptPreview ?? extracted.summary.title;
    const objective = clip(firstPrompt, 420);

    const stages: StageSummary[] = turns.slice(0, 25).map((turn) => {
      const lastAssistant = turn.assistantTexts[turn.assistantTexts.length - 1] ?? "";
      const touched = new Set<string>();
      for (const tc of turn.toolCalls) {
        if (tc.filePath && (tc.name === "Edit" || tc.name === "Write")) {
          touched.add(tc.filePath);
        }
      }
      const outcome = lastAssistant
        ? clip(lastAssistant, 220)
        : turn.toolCalls.length > 0
          ? `Executed ${turn.toolCalls.length} tool call(s) (${[...new Set(turn.toolCalls.map((t) => t.name))].join(", ")})`
          : "(no assistant response recorded)";
      return {
        stage: turn.index,
        title: clip(turn.userPrompt, 120),
        outcome,
        keyFiles: [...touched].slice(0, 6),
        hasErrors: turn.errors.length > 0,
      };
    });

    const dispatchableTasks: DispatchableTask[] = [];

    for (const wf of workflows) {
      for (const node of wf.nodes) {
        if (node.status === "failed" || node.status === "interrupted" || node.status === "running") {
          const sub = node.subagent;
          const reason =
            sub && sub.errors.length > 0
              ? clip(sub.errors[sub.errors.length - 1]!, 180)
              : node.status === "failed"
                ? "Workflow node recorded as failed in journal.jsonl (likely quota/interruption or execution error)."
                : "Workflow node started without completion result in journal.jsonl.";
          dispatchableTasks.push({
            id: `${wf.runId}:${node.agentId}`,
            title: `[Workflow ${wf.workflowName}] ${node.phase} / ${node.label}`,
            source: "workflow",
            status: node.status,
            phase: node.phase,
            workflowRunId: wf.runId,
            agentId: node.agentId,
            reason,
            contextPath: sub ? `context/subagents/agent_${node.agentId}.md` : `context/workflows/${wf.runId}.md`,
            touchedFiles: sub?.modifiedFiles ?? [],
            suggestedAction: `Dispatch a subagent with context/workflows/${wf.runId}.md and ${
              sub ? `context/subagents/agent_${node.agentId}.md` : "workflow constraints"
            } to verify disk state and complete "${node.label}".`,
          });
        }
      }
    }

    for (const sub of subagents) {
      if (sub.source !== "standalone") continue;
      if (sub.status === "failed" || sub.status === "interrupted" || sub.status === "running") {
        dispatchableTasks.push({
          id: `subagent:${sub.agentId}`,
          title: `[Subagent] ${sub.label}`,
          source: "subagent",
          status: sub.status,
          agentId: sub.agentId,
          reason:
            sub.errors.length > 0
              ? clip(sub.errors[sub.errors.length - 1]!, 180)
              : "Standalone subagent did not finish cleanly.",
          contextPath: `context/subagents/agent_${sub.agentId}.md`,
          touchedFiles: sub.modifiedFiles,
          suggestedAction: `Review context/subagents/agent_${sub.agentId}.md and re-dispatch if its work is still needed.`,
        });
      }
    }

    const lastTurn = turns[turns.length - 1];
    const lastAssistant = lastTurn?.assistantTexts[lastTurn.assistantTexts.length - 1];
    const failedWorkflowNodes = workflows.reduce(
      (sum, wf) => sum + wf.nodes.filter((n) => n.status === "failed" || n.status === "interrupted").length,
      0
    );
    const totalWorkflowNodes = workflows.reduce((sum, wf) => sum + wf.nodes.length, 0);

    const isQuotaError = (text: string | undefined): boolean =>
      Boolean(text && /(?:403|429|余额|额度|quota|rate.?limit|credit|billing)/i.test(text));

    let interruptionDiagnosis: string;
    if (isQuotaError(lastAssistant)) {
      interruptionDiagnosis = `Session hit API quota/rate-limit (${clip(lastAssistant!, 120)}). ${failedWorkflowNodes > 0 ? `${failedWorkflowNodes}/${totalWorkflowNodes} workflow node(s) remain incomplete.` : "Verify disk state and continue pending work."}`;
    } else if (failedWorkflowNodes > 0) {
      interruptionDiagnosis = `Session stopped with ${failedWorkflowNodes}/${totalWorkflowNodes} workflow node(s) failed or interrupted. Check disk state before re-dispatching pending nodes.`;
    } else if (dispatchableTasks.length > 0) {
      interruptionDiagnosis = `Session has ${dispatchableTasks.length} unfinished subagent task(s).`;
    } else if (lastTurn && lastTurn.assistantTexts.length === 0 && lastTurn.toolCalls.length > 0) {
      interruptionDiagnosis = `Last turn (#${lastTurn.index}) stopped mid-tool-execution without a final assistant summary.`;
    } else if (lastTurn && lastTurn.errors.length > 0) {
      interruptionDiagnosis = `Last turn (#${lastTurn.index}) encountered error(s): ${clip(lastTurn.errors[lastTurn.errors.length - 1]!, 180)}`;
    } else {
      interruptionDiagnosis = `Main transcript ended after turn #${turns.length} (${extracted.summary.status}). Ready for follow-up or verification.`;
    }

    const modifiedCount = files.filter((f) => f.edits > 0 || f.writes > 0).length;
    const currentState = lastAssistant
      ? `Modified ${modifiedCount} file(s) across ${turns.length} turn(s). Last assistant note: ${clip(lastAssistant, 260)}`
      : `Modified ${modifiedCount} file(s) across ${turns.length} turn(s), ${workflows.length} workflow(s), ${subagents.length} subagent(s).`;

    const allDecisionSources = [
      ...turns.map((t) => t.userPrompt),
      ...turns.flatMap((t) => t.assistantTexts),
      ...extracted.memories.map((m) => m.content),
    ];
    const keyDecisions = extractDecisions(allDecisionSources);

    const nextSteps: string[] = [
      `Inspect workspace disk state at \`${extracted.workspace.path}\` before editing (disk is the source of truth).`,
    ];
    if (dispatchableTasks.length > 0) {
      nextSteps.push(
        `Resume or re-dispatch ${dispatchableTasks.length} incomplete workflow/subagent task(s) listed in the Dispatch Table (parallelize disjoint scopes).`
      );
    }
    if (modifiedCount > 0) {
      nextSteps.push(`Verify the ${modifiedCount} modified file(s) listed in \`context/files.md\` and run focused tests.`);
    }
    nextSteps.push(`Read \`context/timeline.md\` or grep \`raw/main.cleaned.jsonl\` only when exact historical detail is needed.`);

    return {
      summarizerName: this.name,
      objective,
      currentState,
      interruptionDiagnosis,
      keyDecisions,
      stages,
      dispatchableTasks,
      nextSteps,
    };
  }
}
