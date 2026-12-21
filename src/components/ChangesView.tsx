import {
  Action,
  ActionPanel,
  Alert,
  Color,
  Detail,
  Icon,
  Keyboard,
  List,
  confirmAlert,
  type Image,
} from "@raycast/api";
import path from "node:path";
import { useCallback, useEffect, useState } from "react";
import {
  type ChangedFile,
  type ChangeKind,
  addToGitignore,
  canDiscard,
  diffAgainstHead,
  discardChanges,
  ignoreInRepo,
  listChanges,
  stashAll,
  trashUntracked,
} from "../lib/changes";
import { getConfig } from "../lib/config";
import type { Repo } from "../lib/types";
import { errorMessage, relativeTime } from "../lib/util";
import { gitToolActions } from "./gitToolActions";
import { withToast } from "./withToast";

/** Opens Review Changes, in the list's action panel and wherever a repository's changes are offered. */
export const REVIEW_CHANGES_SHORTCUT: Keyboard.Shortcut = { modifiers: ["cmd", "shift"], key: "e" };

const KIND_STYLE: Record<ChangeKind, { icon: Image.ImageLike; color: Color }> = {
  modified: { icon: { source: Icon.Pencil, tintColor: Color.Yellow }, color: Color.Yellow },
  added: { icon: { source: Icon.PlusCircle, tintColor: Color.Green }, color: Color.Green },
  deleted: { icon: { source: Icon.MinusCircle, tintColor: Color.Red }, color: Color.Red },
  renamed: { icon: { source: Icon.ArrowRight, tintColor: Color.Blue }, color: Color.Blue },
  copied: { icon: { source: Icon.CopyClipboard, tintColor: Color.Blue }, color: Color.Blue },
  "type changed": { icon: { source: Icon.Switch, tintColor: Color.Yellow }, color: Color.Yellow },
  conflicted: { icon: { source: Icon.ExclamationMark, tintColor: Color.Red }, color: Color.Red },
};

/** How long ago a file changed on disk, as the list and the detail panel show it. */
export function changeAge(file: ChangedFile): string | undefined {
  return file.modifiedAt === undefined ? undefined : relativeTime(new Date(file.modifiedAt).toISOString());
}

/** One letter per file, like `git status --short`: `?` untracked, else the kind's initial (`U` conflicted). */
/** What the list says about a change that leaves the content as it is. */
export function sameContentNote(file: ChangedFile): string | undefined {
  if (file.sameContent === "mode") return "mode only";
  if (file.sameContent === "line endings") return "line endings only";
  return undefined;
}

export function changeLetter(file: ChangedFile): string {
  if (file.untracked) return "?";
  if (file.kind === "conflicted") return "U";
  if (file.kind === "type changed") return "T";
  return (file.kind ?? "modified")[0].toUpperCase();
}

function fileIcon(file: ChangedFile): Image.ImageLike {
  if (file.submodule) return { source: Icon.Box, tintColor: Color.Yellow };
  if (file.untracked) {
    return { source: file.path.endsWith("/") ? Icon.Folder : Icon.QuestionMarkCircle, tintColor: Color.SecondaryText };
  }
  return KIND_STYLE[file.kind ?? "modified"].icon;
}

function fileAccessories(file: ChangedFile): List.Item.Accessory[] {
  const accessories: List.Item.Accessory[] = [];
  if (file.untracked) {
    accessories.push({ tag: { value: "untracked", color: Color.SecondaryText } });
  } else {
    const kind = file.kind ?? "modified";
    accessories.push({ tag: { value: kind, color: KIND_STYLE[kind].color } });
    const note = sameContentNote(file);
    if (note) {
      accessories.push({
        tag: { value: note, color: Color.SecondaryText },
        tooltip:
          file.sameContent === "mode"
            ? "Only the file mode changed (such as the execute bit); the content is as in HEAD"
            : "Only line endings changed (LF and CRLF); the content is otherwise as in HEAD",
      });
    }
    if (file.staged) {
      accessories.push({
        tag: { value: file.unstaged ? "partly staged" : "staged", color: Color.Green },
        tooltip: file.unstaged ? "Staged, with further changes not staged" : "Staged for the next commit",
      });
    }
  }
  const age = changeAge(file);
  if (age) accessories.push({ text: age, tooltip: "Last modified on disk" });
  return accessories;
}

/** The longest run of backticks in `text` plus one (at least three), so a fence can't be closed by the diff. */
function fence(text: string): string {
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  return "`".repeat(Math.max(3, longest + 1));
}

function DiffView({ repo, file }: { repo: Repo; file: ChangedFile }) {
  const [diff, setDiff] = useState<string>();
  const [error, setError] = useState<string>();
  useEffect(() => {
    diffAgainstHead(repo.fullPath, file).then(setDiff, (reason) => setError(errorMessage(reason)));
  }, [repo.fullPath, file.path]);
  const text = error ?? diff;
  const markdown =
    text === undefined
      ? ""
      : error
        ? `**Could not show the diff:** ${error}`
        : text
          ? `${fence(text)}diff\n${text}\n${fence(text)}`
          : "_No difference to HEAD in the content (only the file mode, say)._";
  const absolute = path.join(repo.fullPath, file.path);
  return (
    <Detail
      navigationTitle="Diff"
      isLoading={text === undefined}
      markdown={markdown}
      actions={
        <ActionPanel>
          {file.kind !== "deleted" && (
            <Action.Open title="Open in Editor" target={absolute} application={getConfig().editorApp} />
          )}
          {diff && <Action.CopyToClipboard title="Copy Diff" content={diff} />}
          {gitToolActions(repo.fullPath)}
        </ActionPanel>
      }
    />
  );
}

/**
 * Review Changes: the repository's changed and untracked files, each with what can be done about it —
 * look at the diff, discard, ignore in this clone or for everyone, move to the Trash — and the git tool for
 * anything beyond. The list reloads after every action and the repository's row follows (`onChanged`).
 */
export function ChangesView({ repo, onChanged }: { repo: Repo; onChanged: () => Promise<void> | void }) {
  const [files, setFiles] = useState<ChangedFile[]>();
  const [error, setError] = useState<string>();

  const load = useCallback(async () => {
    try {
      setFiles(await listChanges(repo.fullPath));
      setError(undefined);
    } catch (reason) {
      setError(errorMessage(reason));
    }
  }, [repo.fullPath]);

  useEffect(() => {
    load();
  }, [load]);

  /** Runs an action under a toast, then reloads the files and the repository's row. */
  const act = (title: string, work: () => Promise<string | void>) =>
    withToast(title, async () => {
      try {
        return await work();
      } finally {
        await load();
        await onChanged();
      }
    });

  const tracked = files?.filter((file) => !file.untracked) ?? [];
  const untracked = files?.filter((file) => file.untracked) ?? [];

  const repositoryActions = (
    <ActionPanel.Section title="Repository">
      {gitToolActions(repo.fullPath)}
      <Action
        title="Stash All (Including Untracked)"
        icon={Icon.Tray}
        onAction={() => act("Stashing all changes…", () => stashAll(repo.fullPath).then(() => "Stashed"))}
      />
      <Action title="Reload" icon={Icon.ArrowClockwise} shortcut={Keyboard.Shortcut.Common.Refresh} onAction={load} />
    </ActionPanel.Section>
  );

  const fileActions = (file: ChangedFile) => {
    // Display and open only; the actions that change something check the path themselves (`insideRepo`).
    const absolute = path.join(repo.fullPath, file.path);
    const name = file.path.replace(/\/$/, "");
    const exists = file.modifiedAt !== undefined;
    const open = exists && (
      <Action.Open
        key="open"
        title={file.path.endsWith("/") ? "Show in Finder" : "Open in Editor"}
        icon={file.path.endsWith("/") ? Icon.Finder : Icon.Code}
        target={absolute}
        application={file.path.endsWith("/") ? undefined : getConfig().editorApp}
      />
    );
    const common = (
      <ActionPanel.Section>
        <Action.CopyToClipboard title="Copy Path" content={absolute} shortcut={Keyboard.Shortcut.Common.Copy} />
        {exists && <Action.ShowInFinder path={absolute} />}
      </ActionPanel.Section>
    );

    if (file.untracked) {
      return (
        <ActionPanel title={name}>
          <ActionPanel.Section>
            <Action
              // The target in the title, in words Raycast's title-case lint rule leaves alone: its autofix turned
              // ".gitignore" into ".Gitignore".
              title="Ignore in This Repo (Git Exclude)"
              icon={Icon.EyeDisabled}
              onAction={() =>
                act(
                  `Ignoring ${name}…`,
                  async () => `Added ${await ignoreInRepo(repo.fullPath, file.path)} to .git/info/exclude`,
                )
              }
            />
            {open}
            <Action
              title="Add to Gitignore (Shared)"
              icon={Icon.Document}
              onAction={() =>
                act(
                  `Ignoring ${name}…`,
                  async () => `Added ${await addToGitignore(repo.fullPath, file.path)} to .gitignore`,
                )
              }
            />
            <Action
              title="Move to Trash"
              icon={Icon.Trash}
              style={Action.Style.Destructive}
              shortcut={Keyboard.Shortcut.Common.Remove}
              onAction={async () => {
                const confirmed = await confirmAlert({
                  title: `Move ${path.basename(name)} to the Trash?`,
                  message: file.path,
                  primaryAction: { title: "Move to Trash", style: Alert.ActionStyle.Destructive },
                });
                if (confirmed)
                  await act(`Moving ${name} to the Trash…`, () => trashUntracked(repo.fullPath, file.path));
              }}
            />
          </ActionPanel.Section>
          {common}
          {repositoryActions}
        </ActionPanel>
      );
    }

    return (
      <ActionPanel title={name}>
        <ActionPanel.Section>
          {!file.submodule && (
            <Action.Push title="Show Diff" icon={Icon.Document} target={<DiffView repo={repo} file={file} />} />
          )}
          {open}
          {canDiscard(file) && (
            <Action
              title="Discard Changes"
              icon={Icon.Undo}
              style={Action.Style.Destructive}
              shortcut={Keyboard.Shortcut.Common.Remove}
              onAction={async () => {
                const confirmed = await confirmAlert({
                  title: `Discard the changes to ${path.basename(name)}? A copy of the current file goes to the Trash.`,
                  message: file.path,
                  primaryAction: { title: "Discard", style: Alert.ActionStyle.Destructive },
                });
                if (confirmed) await act(`Discarding changes to ${name}…`, () => discardChanges(repo.fullPath, file));
              }}
            />
          )}
        </ActionPanel.Section>
        {common}
        {repositoryActions}
      </ActionPanel>
    );
  };

  const item = (file: ChangedFile) => (
    <List.Item
      key={`${file.untracked ? "?" : "t"}:${file.path}`}
      title={file.path}
      subtitle={file.origPath ? `from ${file.origPath}` : undefined}
      icon={fileIcon(file)}
      accessories={fileAccessories(file)}
      actions={fileActions(file)}
    />
  );

  return (
    <List
      navigationTitle="Review Changes"
      isLoading={files === undefined && !error}
      searchBarPlaceholder="Filter changed files"
    >
      {error ? (
        <List.EmptyView
          icon={{ source: Icon.XMarkCircle, tintColor: Color.Red }}
          title="Could Not Read the Changes"
          description={error}
          actions={<ActionPanel>{repositoryActions}</ActionPanel>}
        />
      ) : (
        // Not while loading: "No Changes" would flash before the first list.
        files !== undefined && (
          <List.EmptyView
            icon={Icon.CheckCircle}
            title="No Changes"
            description="The working tree matches the last commit."
            actions={<ActionPanel>{repositoryActions}</ActionPanel>}
          />
        )
      )}
      {tracked.length > 0 && (
        <List.Section title="Changes" subtitle={String(tracked.length)}>
          {tracked.map(item)}
        </List.Section>
      )}
      {untracked.length > 0 && (
        <List.Section title="Untracked" subtitle={String(untracked.length)}>
          {untracked.map(item)}
        </List.Section>
      )}
    </List>
  );
}
