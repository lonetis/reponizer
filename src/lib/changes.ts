import { trash } from "@raycast/api";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { git } from "./git";

/**
 * Path arguments are taken literally: a file named `:(glob)*` or `:!x` would otherwise be read as pathspec
 * magic and match other files. Goes before the subcommand.
 */
const LITERAL_PATHSPECS = "--literal-pathspecs";

/** What happened to a file, in the words the list shows. */
export type ChangeKind = "modified" | "added" | "deleted" | "renamed" | "copied" | "type changed" | "conflicted";

export interface ChangedFile {
  /** Path relative to the repository root, POSIX; a folder (untracked, collapsed) ends with `/`. */
  path: string;
  /** The path before a rename or copy. */
  origPath?: string;
  untracked: boolean;
  /** Tracked files only: added/renamed/copied as staged, otherwise what changed in the worktree, else the index. */
  kind?: ChangeKind;
  /** Something is staged for this file. */
  staged: boolean;
  /** The file differs from the index in the working tree. */
  unstaged: boolean;
  /** A submodule rather than a file. */
  submodule: boolean;
  /** Modification time of the file or folder on disk; absent when it is gone (deleted). */
  modifiedAt?: number;
  /** The file mode differs between HEAD, index and worktree (such as a new execute bit). */
  modeChanged?: boolean;
  /** A modified file whose content is the same as in HEAD apart from this: no real change to commit. */
  sameContent?: "mode" | "line endings";
}

const KIND_BY_LETTER: Record<string, ChangeKind> = {
  M: "modified",
  A: "added",
  D: "deleted",
  R: "renamed",
  C: "copied",
  T: "type changed",
};

/**
 * Parses `git status --porcelain=v2 -z` (no `--branch`). Records are NUL-terminated; a rename record (`2`)
 * is followed by one more field, the original path. Ignored records (`!`) are skipped.
 */
export function parseChanges(output: string): ChangedFile[] {
  const fields = output.split("\0");
  const files: ChangedFile[] = [];
  for (let i = 0; i < fields.length; i++) {
    const record = fields[i];
    if (!record) continue;
    const type = record[0];
    if (type === "?") {
      files.push({ path: record.slice(2), untracked: true, staged: false, unstaged: false, submodule: false });
      continue;
    }
    if (type !== "1" && type !== "2" && type !== "u") continue;
    // 1 XY sub mH mI mW hH hI path | 2 XY sub mH mI mW hH hI Xscore path | u XY sub m1 m2 m3 mW h1 h2 h3 path
    const pathField = type === "1" ? 8 : type === "2" ? 9 : 10;
    const parts = record.split(" ");
    const xy = parts[1] ?? "..";
    const filePath = parts.slice(pathField).join(" ");
    const origPath = type === "2" ? fields[++i] : undefined;
    const [x, y] = [xy[0], xy[1]];
    // A new, renamed or copied file stays that, whatever else changed in the worktree since (`AM`, `RM`).
    const letter = "ARC".includes(x) ? x : y !== "." ? y : x;
    files.push({
      path: filePath,
      origPath,
      untracked: false,
      kind: type === "u" ? "conflicted" : (KIND_BY_LETTER[letter] ?? "modified"),
      staged: type !== "u" && x !== ".",
      unstaged: type !== "u" && y !== ".",
      submodule: (parts[2] ?? "N").startsWith("S"),
      modeChanged: type !== "u" && (parts[3] !== parts[4] || parts[4] !== parts[5]),
    });
  }
  return files;
}

/**
 * Marks modified files whose content equals HEAD's apart from the mode or line endings (`sameContent`), from
 * one `diff --numstat` that ignores a CR at line ends: a mode-only change is listed there as `0 0`, a change
 * of line endings alone not at all. Best effort: without HEAD (no commit yet) nothing is marked.
 */
async function markSameContent(repoPath: string, files: ChangedFile[]): Promise<void> {
  const candidates = files.filter((file) => file.kind === "modified" && !file.submodule);
  if (candidates.length === 0) return;
  let output: string;
  try {
    output = await git(repoPath, ["diff", "HEAD", "--numstat", "-z", "--no-renames", "--ignore-cr-at-eol"]);
  } catch {
    return;
  }
  const counts = new Map<string, string>();
  for (const record of output.split("\0")) {
    const match = /^([-\d]+)\t([-\d]+)\t(.*)$/s.exec(record);
    if (match) counts.set(match[3], `${match[1]} ${match[2]}`);
  }
  for (const file of candidates) {
    const count = counts.get(file.path);
    if (count === undefined) file.sameContent = "line endings";
    else if (count === "0 0" && file.modeChanged) file.sameContent = "mode";
  }
}

/** The repository's changed and untracked files, with their modification times, tracked ones first. */
export async function listChanges(repoPath: string): Promise<ChangedFile[]> {
  const output = await git(repoPath, ["status", "--porcelain=v2", "-z", "--untracked-files=normal"]);
  const files = parseChanges(output);
  await markSameContent(repoPath, files);
  await Promise.all(
    files.map(async (file) => {
      const stat = await fs.promises.lstat(path.join(repoPath, file.path)).catch(() => undefined);
      if (stat) file.modifiedAt = stat.mtimeMs;
    }),
  );
  return files.sort((a, b) => Number(a.untracked) - Number(b.untracked) || a.path.localeCompare(b.path));
}

/**
 * The absolute path of `relativePath` inside the repository, refusing anything that would leave it (`..`,
 * an absolute path): the paths come from git's output, which a hostile file name can shape.
 */
export function insideRepo(repoPath: string, relativePath: string): string {
  const root = path.resolve(repoPath);
  const target = path.resolve(root, relativePath);
  if (target === root || !target.startsWith(root + path.sep)) {
    throw new Error(`“${relativePath}” is not inside the repository`);
  }
  return target;
}

/**
 * A gitignore line that matches exactly `relativePath` (a folder when it ends with `/`), anchored to the root
 * with a leading `/` (which also keeps a leading `#` or `!` from meaning a comment or a negation). Glob
 * characters are escaped, and trailing spaces, which gitignore would drop. A newline can't be expressed in gitignore, so such a name is refused.
 */
export function ignorePattern(relativePath: string): string {
  if (/[\n\r]/.test(relativePath)) throw new Error("A file name with a line break can't be ignored by a pattern");
  const isDir = relativePath.endsWith("/");
  const body = (isDir ? relativePath.slice(0, -1) : relativePath)
    .replace(/[\\*?[\]]/g, "\\$&")
    .replace(/ +$/, (spaces) => spaces.replace(/ /g, "\\ "));
  return `/${body}${isDir ? "/" : ""}`;
}

/** Appends `line` to `file`, starting on a line of its own; creates the file and its folder when missing. */
async function appendLine(file: string, line: string): Promise<void> {
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  const current = await fs.promises.readFile(file, "utf8").catch(() => "");
  const lines = current.split(/\r?\n/);
  if (lines.includes(line)) return;
  const prefix = current.length > 0 && !current.endsWith("\n") ? "\n" : "";
  await fs.promises.appendFile(file, `${prefix}${line}\n`);
}

/**
 * Ignores an untracked file or folder in this clone only: a line in the repository's own exclude file
 * (`git rev-parse --git-path info/exclude`, which also finds it for worktrees and `.git` files). Nothing is
 * committed or shared, and nothing outside the repository is touched.
 */
export async function ignoreInRepo(repoPath: string, relativePath: string): Promise<string> {
  const pattern = ignorePattern(relativePath);
  const excludePath = await git(repoPath, ["rev-parse", "--git-path", "info/exclude"]);
  await appendLine(path.resolve(repoPath, excludePath), pattern);
  return pattern;
}

/** Ignores an untracked file or folder for everyone: a line in the repository's root `.gitignore`. */
export async function addToGitignore(repoPath: string, relativePath: string): Promise<string> {
  const pattern = ignorePattern(relativePath);
  await appendLine(path.join(repoPath, ".gitignore"), pattern);
  return pattern;
}

/** Moves an untracked file or folder to the Trash. */
export async function trashUntracked(repoPath: string, relativePath: string): Promise<void> {
  await trash(insideRepo(repoPath, relativePath));
}

/**
 * Whether Discard Changes applies: a file git can restore from HEAD on its own. New, renamed and copied
 * files (not in HEAD under this name), conflicts and submodules are left to the git tool.
 */
export function canDiscard(file: ChangedFile): boolean {
  if (file.untracked || file.submodule || !file.kind) return false;
  return file.kind === "modified" || file.kind === "deleted" || file.kind === "type changed";
}

/**
 * Restores a tracked file to its state in HEAD, staged and unstaged changes alike. The current file is copied
 * to the Trash first, so a discard by mistake can be taken back from there.
 */
export async function discardChanges(repoPath: string, file: ChangedFile): Promise<void> {
  if (!canDiscard(file)) throw new Error(`Changes to “${file.path}” can't be discarded here`);
  const absolute = insideRepo(repoPath, file.path);
  const stat = await fs.promises.lstat(absolute).catch(() => undefined);
  if (stat?.isFile()) {
    const backupDir = path.join(os.tmpdir(), "reponizer-discarded", crypto.randomUUID());
    await fs.promises.mkdir(backupDir, { recursive: true });
    const backup = path.join(backupDir, path.basename(absolute));
    await fs.promises.copyFile(absolute, backup);
    await trash(backup);
    await fs.promises.rm(backupDir, { recursive: true, force: true });
  }
  await git(repoPath, [LITERAL_PATHSPECS, "restore", "--source=HEAD", "--staged", "--worktree", "--", file.path]);
}

/** Stashes every change, untracked files included, under a message that says where it came from. */
export async function stashAll(repoPath: string): Promise<void> {
  const stamp = new Date().toISOString().slice(0, 16).replace("T", " ");
  await git(repoPath, ["stash", "push", "--include-untracked", "--message", `Reponizer ${stamp}`]);
}

/** Largest diff shown in the list; Raycast renders the markdown slowly beyond this. */
const MAX_DIFF_CHARS = 60_000;

/** The file's diff against HEAD (staged and unstaged together), as plain unified-diff text. */
export async function diffAgainstHead(repoPath: string, file: ChangedFile): Promise<string> {
  const paths = file.origPath ? [file.origPath, file.path] : [file.path];
  const diff = await git(repoPath, [
    LITERAL_PATHSPECS,
    "diff",
    "--no-color",
    "--no-ext-diff",
    // A textconv driver is a command from the repository's config, like an external diff.
    "--no-textconv",
    "--find-renames",
    "HEAD",
    "--",
    ...paths,
  ]);
  if (diff.length <= MAX_DIFF_CHARS) return diff;
  return `${diff.slice(0, MAX_DIFF_CHARS)}\n… (diff truncated; open the file or the git tool for the rest)`;
}

/** Ignored files and folders that offloading would delete with the working copy (`.env`, build output). */
export async function listIgnored(repoPath: string): Promise<string[]> {
  const output = await git(repoPath, [
    "status",
    "--porcelain=v2",
    "-z",
    "--ignored=traditional",
    "--untracked-files=normal",
  ]);
  return output
    .split("\0")
    .filter((record) => record.startsWith("! "))
    .map((record) => record.slice(2));
}
