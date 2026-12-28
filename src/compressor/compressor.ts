import { createHash } from "node:crypto";
import type {
  BlobEntry,
  CleanedEvent,
  CommandExecution,
  CompressedSession,
  CompressionStats,
  ExtractedSession,
} from "../domain/types.js";

export interface CompressOptions {
  maxInlineToolChars?: number;
}

const DEFAULT_MAX_INLINE_TOOL_CHARS = 1200;

function formatTailPreview(text: string, isError: boolean, maxChars: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  if (isError) {
    const headLen = Math.floor(maxChars * 0.3);
    const tailLen = Math.max(80, maxChars - headLen - 40);
    return `${trimmed.slice(0, headLen)}\n... [middle truncated] ...\n${trimmed.slice(-tailLen)}`;
  }
  const headLen = Math.floor(maxChars * 0.7);
  const tailLen = Math.max(80, maxChars - headLen - 40);
  return `${trimmed.slice(0, headLen)}\n... [truncated] ...\n${trimmed.slice(-tailLen)}`;
}

export function compressSession(
  extracted: ExtractedSession,
  options: CompressOptions = {}
): CompressedSession {
  const maxInline = options.maxInlineToolChars ?? DEFAULT_MAX_INLINE_TOOL_CHARS;
  const blobs: BlobEntry[] = [];
  const blobByHash = new Map<string, string>();
  const blobByToolUseId = new Map<string, string>();
  let blobCounter = 0;
  let collapsedReadCount = 0;
  let externalizedOutputCount = 0;

  const storeBlob = (prefix: string, source: string, toolName: string, content: string): string => {
    const hash = createHash("sha256").update(content).digest("hex").slice(0, 16);
    const existing = blobByHash.get(hash);
    if (existing) return existing;
    blobCounter++;
    const id = `${prefix}_${String(blobCounter).padStart(4, "0")}`;
    blobByHash.set(hash, id);
    blobs.push({
      id,
      source,
      toolName,
      bytes: Buffer.byteLength(content, "utf8"),
      content,
    });
    return id;
  };

  const compactEvents = (events: CleanedEvent[], sourceTag: string): void => {
    for (const ev of events) {
      if (ev.role === "tool_result" && ev.toolResult) {
        const tr = ev.toolResult;
        if (tr.toolName === "Read" && !tr.isError) {
          collapsedReadCount++;
          continue;
        }
        if (tr.persistedOutputPath) {
          externalizedOutputCount++;
          continue;
        }
        if (tr.summary.length > maxInline) {
          const bytes = Buffer.byteLength(tr.summary, "utf8");
          const id = storeBlob("blob", sourceTag, tr.toolName ?? "tool", tr.summary);
          blobByToolUseId.set(tr.toolUseId, id);
          externalizedOutputCount++;
          tr.blobId = id;
          tr.summary =
            formatTailPreview(tr.summary, tr.isError, maxInline) +
            `\n[full output externalized -> raw/blobs/${id}.txt (${bytes} bytes)]`;
        }
      }
    }
  };

  const compactCommands = (commands: CommandExecution[], sourceTag: string): void => {
    for (const cmd of commands) {
      if (cmd.outputPreview.length > maxInline) {
        const linkedId =
          blobByToolUseId.get(cmd.toolUseId) ??
          storeBlob("cmd", sourceTag, "Bash", cmd.outputPreview);
        cmd.blobId = linkedId;
        cmd.outputPreview = formatTailPreview(cmd.outputPreview, cmd.isError, Math.min(maxInline, 600));
      }
    }
  };

  compactEvents(extracted.cleanedEvents, "main");
  compactCommands(extracted.commands, "main");

  for (const sub of extracted.subagents) {
    compactEvents(sub.cleanedEvents, `agent:${sub.agentId}`);
    compactCommands(sub.commands, `agent:${sub.agentId}`);
  }

  let cleanedEventsBytes = 0;
  for (const ev of extracted.cleanedEvents) {
    cleanedEventsBytes += Buffer.byteLength(JSON.stringify(ev), "utf8") + 1;
  }
  for (const sub of extracted.subagents) {
    for (const ev of sub.cleanedEvents) {
      cleanedEventsBytes += Buffer.byteLength(JSON.stringify(ev), "utf8") + 1;
    }
  }

  const blobsTotalBytes = blobs.reduce((sum, b) => sum + b.bytes, 0);
  const rawTotalBytes = extracted.rawBytes;
  const reductionRatio =
    rawTotalBytes > 0
      ? Number(Math.max(0, 1 - cleanedEventsBytes / rawTotalBytes).toFixed(4))
      : 0;

  const stats: CompressionStats = {
    rawTotalBytes,
    cleanedEventsBytes,
    blobsCount: blobs.length,
    blobsTotalBytes,
    droppedNoiseRecords: extracted.droppedNoiseRecords,
    collapsedReadCount,
    externalizedOutputCount,
    reductionRatio,
  };

  return { extracted, blobs, stats };
}
