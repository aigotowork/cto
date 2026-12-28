export type AgentExecutionStatus =
  | "completed"
  | "failed"
  | "interrupted"
  | "running"
  | "unknown";

export interface SessionSummary {
  sessionId: string;
  shortId: string;
  projectEncoded: string;
  projectPath: string;
  projectName: string;
  title: string;
  lastPromptPreview: string;
  jsonlPath: string;
  sizeBytes: number;
  updatedAt: string;
  startedAt: string | null;
  status: string;
  subagentCount: number;
  workflowCount: number;
  hasFailedWorkflowNode: boolean;
  hasApiError: boolean;
}

export interface FileOperationSummary {
  path: string;
  edits: number;
  writes: number;
  reads: number;
  lastOp: "edit" | "write" | "read";
  lastTimestamp: string | null;
  touchedBy: string[];
}

export interface CommandExecution {
  toolUseId: string;
  command: string;
  description?: string;
  timestamp: string | null;
  isError: boolean;
  outputPreview: string;
  outputBytes: number;
  blobId?: string;
  actor: string;
}

export interface ToolCallRecord {
  id: string;
  name: string;
  inputSummary: string;
  filePath?: string;
  command?: string;
  timestamp: string | null;
  isError: boolean;
  resultPreview: string;
  resultBytes: number;
  blobId?: string;
  persistedOutputPath?: string;
}

export interface CleanedEvent {
  seq: number;
  timestamp: string | null;
  role: "user" | "assistant" | "tool_result" | "system";
  text?: string;
  toolUse?: {
    id: string;
    name: string;
    summary: string;
    filePath?: string;
  };
  toolResult?: {
    toolUseId: string;
    toolName?: string;
    isError: boolean;
    summary: string;
    blobId?: string;
    persistedOutputPath?: string;
  };
}

export interface ConversationTurn {
  index: number;
  timestamp: string | null;
  userPrompt: string;
  assistantTexts: string[];
  toolCalls: ToolCallRecord[];
  errors: string[];
}

export interface SubagentRecord {
  agentId: string;
  source: "standalone" | "workflow";
  workflowRunId?: string;
  workflowPhase?: string;
  label: string;
  agentType: string;
  description: string;
  toolUseId?: string;
  model?: string;
  status: AgentExecutionStatus;
  prompt: string;
  finalResponse: string;
  structuredResult?: unknown;
  modifiedFiles: string[];
  readFiles: string[];
  commands: CommandExecution[];
  errors: string[];
  cleanedEvents: CleanedEvent[];
  rawBytes: number;
  malformedLines: number;
  jsonlPath: string;
}

export interface WorkflowPhaseSpec {
  title: string;
  detail?: string;
}

export interface WorkflowNodeRecord {
  agentId: string;
  key?: string;
  label: string;
  phase: string;
  status: AgentExecutionStatus;
  attempts?: number;
  previousAgentIds?: string[];
  marksFollowers?: boolean;
  structuredResult?: unknown;
  subagent?: SubagentRecord;
}

export interface WorkflowRecord {
  runId: string;
  workflowName: string;
  description: string;
  status: AgentExecutionStatus;
  timestamp: string | null;
  durationMs?: number;
  defaultModel?: string;
  summary?: string;
  phases: WorkflowPhaseSpec[];
  scriptPreview: string;
  scriptPath?: string;
  nodes: WorkflowNodeRecord[];
  journalEventsCount: number;
}

export interface ProjectMemoryEntry {
  filename: string;
  path: string;
  content: string;
}

export interface WorkspaceStatus {
  exists: boolean;
  path: string;
  isGitRepo: boolean;
  gitBranch?: string;
  gitStatusShort?: string;
  gitDiffStat?: string;
}

export interface ExtractedSession {
  summary: SessionSummary;
  turns: ConversationTurn[];
  cleanedEvents: CleanedEvent[];
  files: FileOperationSummary[];
  commands: CommandExecution[];
  subagents: SubagentRecord[];
  workflows: WorkflowRecord[];
  memories: ProjectMemoryEntry[];
  workspace: WorkspaceStatus;
  rawBytes: number;
  droppedNoiseRecords: number;
  malformedLines: number;
}

export interface BlobEntry {
  id: string;
  source: string;
  toolName: string;
  bytes: number;
  content: string;
}

export interface CompressionStats {
  rawTotalBytes: number;
  cleanedEventsBytes: number;
  blobsCount: number;
  blobsTotalBytes: number;
  droppedNoiseRecords: number;
  collapsedReadCount: number;
  externalizedOutputCount: number;
  reductionRatio: number;
}

export interface CompressedSession {
  extracted: ExtractedSession;
  blobs: BlobEntry[];
  stats: CompressionStats;
}

export interface DispatchableTask {
  id: string;
  title: string;
  source: "workflow" | "subagent" | "main";
  status: AgentExecutionStatus;
  phase?: string;
  workflowRunId?: string;
  agentId?: string;
  reason: string;
  contextPath: string;
  touchedFiles: string[];
  suggestedAction: string;
}

export interface StageSummary {
  stage: number;
  title: string;
  outcome: string;
  keyFiles: string[];
  hasErrors: boolean;
}

export interface SemanticSummary {
  summarizerName: string;
  objective: string;
  currentState: string;
  interruptionDiagnosis: string;
  keyDecisions: string[];
  stages: StageSummary[];
  dispatchableTasks: DispatchableTask[];
  nextSteps: string[];
}

export interface BundleManifest {
  schemaVersion: "1.0";
  generatedAt: string;
  generator: {
    name: "cto";
    version: string;
    summarizer: string;
  };
  session: {
    sessionId: string;
    shortId: string;
    title: string;
    projectPath: string;
    projectName: string;
    updatedAt: string;
    startedAt: string | null;
    claudeStatus: string;
  };
  workspace: WorkspaceStatus;
  metrics: {
    turns: number;
    modifiedFiles: number;
    readFiles: number;
    standaloneSubagents: number;
    workflows: number;
    workflowNodesTotal: number;
    workflowNodesFailedOrIncomplete: number;
    malformedLines: number;
    redactedSecretsCount?: number;
    compression: CompressionStats;
  };
  files: {
    handoff: string;
    manifest: string;
    prompt: string;
    skill: string;
    timeline: string;
    filesIndex: string;
    memory?: string;
    workflows: Array<{
      runId: string;
      name: string;
      status: AgentExecutionStatus;
      path: string;
    }>;
    subagents: Array<{
      agentId: string;
      label: string;
      source: "standalone" | "workflow";
      status: AgentExecutionStatus;
      path: string;
      rawPath?: string;
    }>;
    rawMain?: string;
    blobsDir?: string;
  };
}

export interface ExportOptions {
  sessionId: string;
  claudeDir?: string;
  outputRoot?: string;
  bundleSlug?: string;
  includeRaw?: boolean;
  writeSkill?: boolean;
  redact?: boolean;
  maxInlineToolChars?: number;
  summarizer?: ContextSummarizer;
}

export interface ExportResult {
  bundleDir: string;
  outputRoot: string;
  handoffPath: string;
  promptPath: string;
  manifestPath: string;
  skillPath: string | null;
  manifest: BundleManifest;
  summary: SemanticSummary;
  handoffPrompt: string;
}

export interface ContextSummarizer {
  readonly name: string;
  summarize(input: CompressedSession): Promise<SemanticSummary>;
}

export interface OpenCodeDispatchRecord {
  opencodeSessionId: string;
  serverUrl: string;
  dispatchedAt: string;
  agent?: string;
  model?: string;
}

export interface CtoIndexEntry {
  slug: string;
  sessionId: string;
  title: string;
  projectPath: string;
  generatedAt: string;
  handoffPath: string;
  manifestPath: string;
  dispatch?: OpenCodeDispatchRecord;
}

export interface CtoIndexFile {
  schemaVersion: "1.0";
  updatedAt: string;
  skill: string | null;
  bundles: CtoIndexEntry[];
}

export interface OpenCodeModelSpec {
  providerID: string;
  id: string;
  variant?: string;
}

export interface OpenCodeSessionStatusInfo {
  id: string;
  title?: string;
  outcome?: string;
  isActive: boolean;
  activeType?: string;
  updatedAt?: string;
  tokens?: {
    input: number;
    output: number;
  };
}

export interface OpenCodeSessionClient {
  readonly serverUrl: string;
  createSession(input: {
    directory: string;
    title: string;
    agent?: string;
    model?: OpenCodeModelSpec;
    metadata?: Record<string, string | number | boolean | null>;
  }): Promise<{ id: string }>;
  sendPrompt(input: {
    sessionID: string;
    text: string;
    metadata?: Record<string, string | number | boolean | null>;
  }): Promise<void>;
  getActiveSessions?(): Promise<Record<string, { type: string }>>;
  getSessionInfo?(sessionID: string): Promise<OpenCodeSessionStatusInfo | null>;
}

export interface DispatchedStatusItem {
  claudeSessionId: string;
  shortId: string;
  title: string;
  projectPath: string;
  opencodeSessionId: string;
  serverUrl: string;
  dispatchedAt: string;
  state: string;
  tokensInput?: number;
  tokensOutput?: number;
  attachCommand: string;
  error?: string;
}

export interface StatusReport {
  serverUrl: string;
  total: number;
  running: number;
  succeeded: number;
  failed: number;
  other: number;
  items: DispatchedStatusItem[];
}

export type ResumeItemStatus =
  | "dispatched"
  | "dry_run"
  | "skipped_already_dispatched"
  | "skipped_missing_workspace"
  | "error";

export interface ResumeItemResult {
  claudeSessionId: string;
  shortId: string;
  title: string;
  projectPath: string;
  outputRoot: string;
  bundleDir?: string;
  handoffPath?: string;
  opencodeSessionId?: string;
  serverUrl?: string;
  status: ResumeItemStatus;
  reason?: string;
  attachCommand?: string;
}

export interface ResumeOptions {
  sessionIds?: string[];
  claudeDir?: string;
  projectFilter?: string;
  failedOnly?: boolean;
  latest?: boolean;
  since?: string;
  limit?: number;
  outputRoot?: string;
  includeRaw?: boolean;
  writeSkill?: boolean;
  agent?: string;
  model?: string;
  serverUrl?: string;
  extraInstruction?: string;
  dryRun?: boolean;
  force?: boolean;
  summarizer?: ContextSummarizer;
  client?: OpenCodeSessionClient;
}

export interface ResumeBatchResult {
  dryRun: boolean;
  totalMatched: number;
  dispatched: number;
  skipped: number;
  errors: number;
  items: ResumeItemResult[];
}

