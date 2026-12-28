import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";

export interface JsonlReadResult {
  totalLines: number;
  parsedLines: number;
  malformedLines: number;
}

export async function streamJsonl(
  filePath: string,
  onRecord: (record: Record<string, unknown>, lineNumber: number) => void
): Promise<JsonlReadResult> {
  const stream = createReadStream(filePath, { encoding: "utf8" });
  const rl = createInterface({ input: stream, crlfDelay: Infinity });
  let totalLines = 0;
  let parsedLines = 0;
  let malformedLines = 0;

  for await (const rawLine of rl) {
    const line = rawLine.trim();
    if (!line) continue;
    totalLines++;
    try {
      const parsed = JSON.parse(line) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        parsedLines++;
        onRecord(parsed as Record<string, unknown>, totalLines);
      } else {
        malformedLines++;
      }
    } catch {
      malformedLines++;
    }
  }

  return { totalLines, parsedLines, malformedLines };
}
