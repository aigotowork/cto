import { existsSync } from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { WorkspaceStatus } from "../domain/types.js";

const execFileAsync = promisify(execFile);

async function runGit(cwd: string, args: string[]): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync("git", args, {
      cwd,
      timeout: 3000,
      maxBuffer: 512 * 1024,
    });
    return stdout.trim();
  } catch {
    return null;
  }
}

export async function probeWorkspace(workspacePath: string): Promise<WorkspaceStatus> {
  if (!workspacePath || !existsSync(workspacePath)) {
    return {
      exists: false,
      path: workspacePath,
      isGitRepo: false,
    };
  }

  const isInside = await runGit(workspacePath, ["rev-parse", "--is-inside-work-tree"]);
  if (isInside !== "true") {
    return {
      exists: true,
      path: workspacePath,
      isGitRepo: false,
    };
  }

  const [branch, statusShort, diffStat] = await Promise.all([
    runGit(workspacePath, ["rev-parse", "--abbrev-ref", "HEAD"]),
    runGit(workspacePath, ["status", "--short"]),
    runGit(workspacePath, ["diff", "--stat"]),
  ]);

  return {
    exists: true,
    path: workspacePath,
    isGitRepo: true,
    gitBranch: branch ?? undefined,
    gitStatusShort: statusShort ?? undefined,
    gitDiffStat: diffStat ?? undefined,
  };
}
