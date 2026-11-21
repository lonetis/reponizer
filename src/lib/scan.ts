import type { Dirent } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";

export const OFFLOAD_FILE = "reponizer-offloaded.json";

export interface ScanResult {
  /** Absolute paths of directories containing a .git entry. */
  repos: string[];
  /** Absolute paths of directories containing an offload placeholder file. */
  offloaded: string[];
}

export interface ProjectScanResult {
  /** Absolute paths of projects containing a .git entry. */
  repos: string[];
  /** Absolute paths of projects without git. */
  folders: string[];
}

function isScannedDir(entry: Dirent): boolean {
  return entry.isDirectory() && !entry.name.startsWith(".") && entry.name !== "node_modules";
}

/** Whether `fullPath` is a project: a folder directly inside the projects folder. */
export function isProjectPath(projectsRoot: string | undefined, fullPath: string): boolean {
  return !!projectsRoot && path.dirname(fullPath) === projectsRoot;
}

/**
 * Walk the root looking for git repositories and offload placeholders.
 * Recursion stops at repos (no nested-repo scanning) and at hidden directories.
 * `excludedDir` (the projects folder, when it sits inside the root) is skipped: it holds projects, not repos.
 */
export async function findRepoDirs(root: string, maxDepth: number, excludedDir?: string): Promise<ScanResult> {
  const result: ScanResult = { repos: [], offloaded: [] };
  await walk(root, 0);
  result.repos.sort();
  result.offloaded.sort();
  return result;

  async function walk(dir: string, depth: number): Promise<void> {
    if (dir === excludedDir) return;
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return; // unreadable directory (permissions) — skip rather than abort the scan
    }
    const names = new Set(entries.map((e) => e.name));
    if (names.has(".git")) {
      result.repos.push(dir);
      return;
    }
    if (names.has(OFFLOAD_FILE)) {
      result.offloaded.push(dir);
      return;
    }
    if (depth >= maxDepth) return;
    await Promise.all(entries.filter(isScannedDir).map((e) => walk(path.join(dir, e.name), depth + 1)));
  }
}

/**
 * Every visible folder directly inside the projects folder is one project: a git repository when it
 * holds .git, a plain folder otherwise. Projects never nest, so nothing below them is looked at. A
 * projects folder that does not exist yet holds no projects; one that cannot be read fails the scan.
 * A projects folder above the repos root leaves out the folder that leads to the root.
 */
export async function findProjectDirs(projectsRoot: string, reposRoot: string): Promise<ProjectScanResult> {
  const result: ProjectScanResult = { repos: [], folders: [] };
  let entries: Dirent[];
  try {
    entries = await fs.readdir(projectsRoot, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return result;
    throw new Error(`Projects folder could not be read: ${projectsRoot} (${(error as Error).message})`);
  }
  const leadsToReposRoot = (dir: string) => dir === reposRoot || reposRoot.startsWith(dir + path.sep);
  await Promise.all(
    entries.filter(isScannedDir).map(async (entry) => {
      const project = path.join(projectsRoot, entry.name);
      if (leadsToReposRoot(project)) return;
      let names: string[];
      try {
        names = await fs.readdir(project);
      } catch {
        // Still a project: inspecting it reports why it cannot be read.
        result.folders.push(project);
        return;
      }
      if (names.includes(".git")) result.repos.push(project);
      else result.folders.push(project);
    }),
  );
  result.repos.sort();
  result.folders.sort();
  return result;
}
