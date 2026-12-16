import { getPreferenceValues } from "@raycast/api";
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const execFileAsync = promisify(execFile);

const ONE_PASSWORD_AGENT_SOCK = path.join(
  os.homedir(),
  "Library/Group Containers/2BUA8C4S2C.com.1password/t/agent.sock",
);

let cachedEnv: NodeJS.ProcessEnv | undefined;

/**
 * Raycast does not launch through a login shell, so PATH and SSH_AUTH_SOCK may be missing.
 * Extend PATH with the usual locations and fall back to the 1Password SSH agent socket.
 */
function gitEnv(): NodeJS.ProcessEnv {
  if (cachedEnv) return cachedEnv;
  const env: NodeJS.ProcessEnv = { ...process.env };
  // /bin matters too: git-lfs runs its helpers through `sh` looked up via PATH (and reports a
  // missing sh as a missing "git-lfs"), while macOS only ships /bin/sh.
  const dirs = ["/usr/bin", "/bin", "/usr/sbin", "/sbin", "/usr/local/bin", "/opt/homebrew/bin"];
  env.PATH = [...new Set([...dirs, ...(env.PATH ?? "").split(":")].filter(Boolean))].join(":");
  env.GIT_TERMINAL_PROMPT = "0";
  // Like a shell prompt's status poll: no opportunistic index refresh, so `status` writes nothing
  // (and no post-index-change hook runs) while the user may be working in the repo.
  env.GIT_OPTIONAL_LOCKS = "0";
  env.GIT_SSH_COMMAND = env.GIT_SSH_COMMAND ?? "ssh -oBatchMode=yes";
  if (!env.SSH_AUTH_SOCK && fs.existsSync(ONE_PASSWORD_AGENT_SOCK)) {
    env.SSH_AUTH_SOCK = ONE_PASSWORD_AGENT_SOCK;
  }
  cachedEnv = env;
  return env;
}

export interface GitOptions {
  /** Defaults to 15s; network operations should pass a higher value. */
  timeoutMs?: number;
  /** Overrides what the command name implies for REPONIZER_GIT_ACCESS (a clone from a local file is `local`). */
  access?: "local" | "network";
}

export class GitError extends Error {
  constructor(
    message: string,
    public readonly args: string[],
    public readonly stderr: string,
  ) {
    super(message);
    this.name = "GitError";
  }

  /** The SSH agent held the key but didn't sign with it: refused, or nobody approved the request in time. */
  get sshAgentRefused(): boolean {
    return sshAgentRefusal(this.stderr) !== undefined;
  }

  /**
   * The server closed or reset the SSH connection, as sshd does to connections beyond its MaxStartups,
   * e.g. when a bulk run opens several at once (`Connection closed by <address> port 22`, at times after
   * `kex_exchange_identification:`).
   */
  get connectionDropped(): boolean {
    return /kex_exchange_identification: |^Connection (closed|reset) by \S+ port \d+/m.test(this.stderr);
  }
}

/**
 * ssh's report of an agent that has the key but didn't sign, e.g. `sign_and_send_pubkey: signing failed for
 * ED25519 "…" from agent: communication with agent failed`. 1Password's agent ends that way when a request
 * waits unapproved: for a background app like Raycast or Tinycast it shows no dialog, it only flags its menu
 * bar icon, and gives up after a minute. git then only says "Could not read from remote repository".
 */
function sshAgentRefusal(stderr: string): string | undefined {
  return /sign_and_send_pubkey: signing failed .*from agent: (.+)/.exec(stderr)?.[1]?.trim();
}

export const SSH_APPROVAL_HINT = "If 1Password holds the key, approve the request from its menu bar icon.";

/**
 * Config every call overrides (the command line wins over every config file):
 * - `log.showSignature` prints gpg/ssh verification ("Good "git" signature for …") into the output of
 *   `log --format=…`, which we parse.
 * - `core.fsmonitor` names a command that `status` runs. Anything with write access to `.git/config`
 *   (a devcontainer or agent with the folder mounted) could plant one, and the scan runs `status` in
 *   every repository.
 */
const BASE_CONFIG = ["-c", "log.showSignature=false", "-c", "core.fsmonitor=false"];

/**
 * Commands whose hooks are the user's intent (git-lfs' pre-push and post-merge hooks among them).
 * Every other call, the scan above all, runs without hooks: `fetch` triggers reference-transaction,
 * `stash` post-index-change, and a hook planted in `.git/hooks` would run on every scan.
 */
const HOOK_COMMANDS = new Set(["pull", "push", "merge", "commit", "clone"]);

/** Commands that reach a remote: a wrapper grants network, SSH agent and credentials to these alone. */
const NETWORK_COMMANDS = new Set(["fetch", "pull", "push", "clone", "ls-remote"]);

/**
 * The program run as git: the "Git Executable" preference, else `git` from the repaired PATH. A wrapper
 * there (say, one that runs git in a sandbox) learns what a call needs from how it is started: its working
 * directory is the repository (for a clone the new, empty folder), and `REPONIZER_GIT_ACCESS` says
 * `network` or `local`. Checked on every call, so a fixed preference takes effect at once.
 */
function gitProgram(): string {
  const configured = getPreferenceValues<Preferences>().gitExecutable?.trim();
  if (!configured) return "git";
  try {
    if (!path.isAbsolute(configured)) throw new Error("not an absolute path");
    fs.accessSync(configured, fs.constants.X_OK);
    if (!fs.statSync(configured).isFile()) throw new Error("not a file");
  } catch {
    throw new GitError(
      `Git Executable "${configured}" is not an executable file. Fix it in the extension preferences.`,
      [],
      "",
    );
  }
  return configured;
}

/** The environment of one call: the repaired one plus what a wrapper needs to know. */
function callEnv(args: string[], access?: GitOptions["access"]): NodeJS.ProcessEnv {
  return {
    ...gitEnv(),
    REPONIZER_GIT_ACCESS: access ?? (NETWORK_COMMANDS.has(subcommand(args)) ? "network" : "local"),
  };
}

/** The git command of `args`, past leading options such as `--literal-pathspecs`. */
function subcommand(args: string[]): string {
  return args.find((arg) => !arg.startsWith("-")) ?? "";
}

/** The full argument list for running `args` in `cwd`. */
function gitArgs(cwd: string, args: string[]): string[] {
  const hooks = HOOK_COMMANDS.has(subcommand(args)) ? [] : ["-c", "core.hooksPath=/dev/null"];
  return [...BASE_CONFIG, ...hooks, "-C", cwd, ...args];
}

/** Run git in `cwd` and return trimmed stdout. Throws GitError with stderr detail on failure. */
export async function git(cwd: string, args: string[], options: GitOptions = {}): Promise<string> {
  try {
    const { stdout } = await execFileAsync(gitProgram(), gitArgs(cwd, args), {
      cwd,
      env: callEnv(args, options.access),
      timeout: options.timeoutMs ?? 15_000,
      maxBuffer: 10 * 1024 * 1024,
    });
    return stdout.trimEnd();
  } catch (error) {
    if (error instanceof GitError) throw error;
    const err = error as NodeJS.ErrnoException & { stderr?: string; killed?: boolean };
    const stderr = (err.stderr ?? "").trim();
    const reason = err.killed ? "timed out" : stderrReason(stderr) || err.message;
    throw new GitError(`git ${args[0]}: ${reason}`, args, stderr);
  }
}

/** The files a detached git call leaves behind: everything it printed, then its exit status. */
export interface DetachedGitFiles {
  output: string;
  status: string;
}

/** Exit status of a git call the watchdog stopped (SIGTERM). */
const KILLED_STATUS = 143;

/**
 * Starts git in a detached process that outlives the command starting it: Tinycast ends a background
 * command after about a minute and a user-started one as soon as another command opens, while a single
 * fetch may wait that long for 1Password alone. The shell writes git's output (stdout and stderr) and
 * then its exit status into `files`, the status renamed into place so that a reader never sees half of
 * it. Its watchdog checks every second and stops git after `timeoutMs`, so nothing lingers.
 */
export function startDetachedGit(cwd: string, args: string[], files: DetachedGitFiles, timeoutMs: number): void {
  const script = `
output="$1"; status="$2"; seconds="$3"; git="$4"; shift 4
"$git" "$@" >"$output" 2>&1 &
pid=$!
( elapsed=0
  while [ "$elapsed" -lt "$seconds" ] && kill -0 "$pid" 2>/dev/null; do sleep 1; elapsed=$((elapsed + 1)); done
  kill "$pid" 2>/dev/null ) &
wait "$pid"
echo "$?" >"$status.tmp" && mv "$status.tmp" "$status"
`;
  const seconds = String(Math.ceil(timeoutMs / 1000));
  const child = spawn(
    "/bin/sh",
    ["-c", script, "reponizer-git", files.output, files.status, seconds, gitProgram(), ...gitArgs(cwd, args)],
    { cwd, env: callEnv(args), detached: true, stdio: "ignore" },
  );
  child.unref();
}

/** A finished detached git call, or undefined while it runs. Its files are removed once read. */
export function readDetachedGit(files: DetachedGitFiles): { status: number; output: string } | undefined {
  if (!fs.existsSync(files.status)) return undefined;
  const status = Number(fs.readFileSync(files.status, "utf8").trim());
  const output = fs.existsSync(files.output) ? fs.readFileSync(files.output, "utf8") : "";
  fs.rmSync(files.status, { force: true });
  fs.rmSync(files.output, { force: true });
  return { status, output };
}

/** The GitError `git()` would have thrown for a failed detached call. */
export function detachedGitError(args: string[], status: number, output: string): GitError {
  const stderr = output.trim();
  const reason = status === KILLED_STATUS ? "timed out" : stderrReason(stderr) || `exit status ${status}`;
  return new GitError(`git ${args[0]}: ${reason}`, args, stderr);
}

/**
 * The line of stderr that explains a failure. Commands like clone print progress ("Cloning
 * into …") to stderr before the actual error, so the first line is often just noise: prefer
 * the last `fatal:`/`error:` line, else the last non-empty one. An SSH agent that didn't sign
 * comes first, and when git only says that the remote couldn't be read, ssh's line before it
 * names the cause (connection reset, permission denied, repository not found).
 */
function stderrReason(stderr: string): string | undefined {
  const refusal = sshAgentRefusal(stderr);
  if (refusal) return `the SSH agent didn't sign with the key (${refusal}). ${SSH_APPROVAL_HINT}`;
  const lines = stderr
    .split(/[\r\n]+/)
    .map((line) => line.trim())
    .filter(Boolean);
  const failure = lines.findLast((line) => /^(fatal|error):/i.test(line));
  if (failure && /^fatal: Could not read from remote repository/i.test(failure)) {
    const cause = lines.slice(0, lines.lastIndexOf(failure)).at(-1);
    if (cause) return cause;
  }
  return failure ?? lines.at(-1);
}

/** Run an arbitrary command with the same environment fixes as git. */
export async function run(
  command: string,
  args: string[],
  options: GitOptions = {},
): Promise<{ stdout: string; stderr: string }> {
  const { stdout, stderr } = await execFileAsync(command, args, {
    env: gitEnv(),
    timeout: options.timeoutMs ?? 60_000,
    maxBuffer: 10 * 1024 * 1024,
  });
  return { stdout, stderr };
}

/**
 * Clones `source` into `destination`, run from inside that folder: created empty first (git accepts an
 * empty one), so a wrapper that grants writes to its working directory alone grants the new repository,
 * not its parent with the neighbouring repositories. A folder created here is removed again on failure.
 */
export async function gitClone(source: string, destination: string, options: GitOptions = {}): Promise<void> {
  const created = !fs.existsSync(destination);
  await fs.promises.mkdir(destination, { recursive: true });
  try {
    await git(destination, ["clone", "--", source, destination], options);
  } catch (error) {
    if (created) await fs.promises.rm(destination, { recursive: true, force: true });
    throw error;
  }
}

/**
 * Runs git where no repository is yet (`ls-remote`): from a fresh empty folder, so a wrapper's write grant
 * covers nothing else. The folder is removed afterwards.
 */
export async function gitOutsideRepo(args: string[], options: GitOptions = {}): Promise<string> {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "reponizer-git-"));
  try {
    return await git(dir, args, options);
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
}

/** Moves a file, copying where a rename can't cross file systems. */
async function moveFile(from: string, to: string): Promise<void> {
  try {
    await fs.promises.rename(from, to);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
    await fs.promises.copyFile(from, to);
    await fs.promises.rm(from, { force: true });
  }
}

/**
 * Copies the local repository `source` into `destination` as a clone would (its branches become
 * `origin/*`, its checked-out branch is checked out, `origin` points at `source`), without one git call
 * touching both: a wrapper that confines git to its working directory can't let a clone read another
 * repository. So `source` writes a bundle of all its refs into its own `.git`, Reponizer moves the file
 * over, and the clone runs inside `destination` — into a hidden folder, since git clones only into an
 * empty one, whose contents then move up. Nothing reaches the network. A folder created here is removed
 * again on failure, and the bundle never stays behind.
 */
export async function gitCopyRepo(source: string, destination: string, options: GitOptions = {}): Promise<void> {
  const id = randomUUID();
  const dotGit = path.join(source, ".git");
  // A linked worktree's git dir lies outside its folder, out of a confined wrapper's reach.
  const bundleDir = fs.existsSync(dotGit) && fs.statSync(dotGit).isDirectory() ? dotGit : source;
  const sourceBundle = path.join(bundleDir, `reponizer-copy-${id}.bundle`);
  const bundle = path.join(destination, `.reponizer-copy-${id}.bundle`);
  const staging = path.join(destination, `.reponizer-copy-${id}`);
  const created = !fs.existsSync(destination);
  try {
    await git(source, ["bundle", "create", sourceBundle, "--all"], options);
    await fs.promises.mkdir(destination, { recursive: true });
    await moveFile(sourceBundle, bundle);
    await git(destination, ["clone", "--", bundle, staging], { ...options, access: "local" });
    for (const name of await fs.promises.readdir(staging)) {
      await fs.promises.rename(path.join(staging, name), path.join(destination, name));
    }
    await fs.promises.rm(staging, { recursive: true, force: true });
    await fs.promises.rm(bundle, { force: true });
    await git(destination, ["remote", "set-url", "--", "origin", source]);
  } catch (error) {
    await fs.promises.rm(sourceBundle, { force: true });
    if (created) {
      await fs.promises.rm(destination, { recursive: true, force: true });
    } else {
      await fs.promises.rm(bundle, { force: true });
      await fs.promises.rm(staging, { recursive: true, force: true });
    }
    throw error;
  }
}
