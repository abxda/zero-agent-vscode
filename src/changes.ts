import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { ToolCallUpdate } from './acp/types';

export interface ChangedFile {
  path: string; // absolute
  existedBefore: boolean;
  /** Content before the turn. undefined when the file did not exist OR when unknown (see beforeKnown). */
  before: string | undefined;
  /** false when the agent changed the file through a shell command and we never snapshotted it. */
  beforeKnown: boolean;
  kept: boolean;
}

const EDIT_TOOLS = new Set(['write_file', 'edit_file', 'apply_patch']);

/**
 * Tracks files the agent touches during a turn so the UI can show
 * Copilot-style "Changed files" with diff / keep / undo.
 *
 * Zero does not stream diffs over ACP; it reports `locations` on tool results
 * and the tool name+args on tool_call/permission. We snapshot files when we
 * first see them referenced (read or about-to-edit) and compare with disk later.
 */
export class ChangeTracker {
  private snapshots = new Map<string, string | undefined>(); // path -> content before turn (undefined = didn't exist)
  private turnChanged = new Map<string, ChangedFile>();
  private lastTurnChanged: ChangedFile[] = [];
  private inTurn = false;
  private watcher: vscode.FileSystemWatcher | undefined;
  private touched = new Set<string>();
  private created = new Set<string>();
  /** tool_call metadata by id, so tool_call_update (which carries no name/kind) can be interpreted. */
  private toolMeta = new Map<string, { name: string; kind?: string; raw: Record<string, unknown> }>();
  private _onDidChange = new vscode.EventEmitter<ChangedFile[]>();
  readonly onDidChange = this._onDidChange.event;

  reset(): void {
    this.snapshots.clear();
    this.turnChanged.clear();
    this.lastTurnChanged = [];
    this.inTurn = false;
    this._onDidChange.fire([]);
  }

  beginTurn(): void {
    this.inTurn = true;
    this.turnChanged.clear();
    this.touched.clear();
    this.created.clear();
    this.toolMeta.clear();
    // Watch the workspace for files the agent creates/changes through shell commands.
    this.watcher?.dispose();
    try {
      this.watcher = vscode.workspace.createFileSystemWatcher('**/*');
      const onFs = (uri: vscode.Uri) => {
        if (uri.scheme !== 'file' || IGNORE_RE.test(uri.fsPath)) {
          return;
        }
        this.touched.add(uri.fsPath);
      };
      this.watcher.onDidCreate((uri) => {
        onFs(uri);
        if (uri.scheme === 'file' && !IGNORE_RE.test(uri.fsPath)) {
          this.created.add(uri.fsPath);
        }
      });
      this.watcher.onDidChange(onFs);
      this.watcher.onDidDelete(onFs);
    } catch {
      this.watcher = undefined;
    }
    // Snapshot open documents: the agent is likely to touch what the user is looking at.
    for (const doc of vscode.workspace.textDocuments) {
      if (doc.uri.scheme === 'file') {
        this.snapshot(doc.uri.fsPath);
      }
    }
  }

  endTurn(): void {
    this.inTurn = false;
    this.watcher?.dispose();
    this.watcher = undefined;
    // Finalize: compute which snapshotted files actually differ now.
    for (const [p, before] of this.snapshots) {
      const after = readOrUndefined(p);
      if (after !== before && !this.turnChanged.has(p)) {
        this.turnChanged.set(p, { path: p, existedBefore: before !== undefined, before, beforeKnown: true, kept: false });
      }
    }
    // Files the watcher saw being created during the turn: "before" is reliably "did not exist".
    for (const p of this.created) {
      if (isDirectory(p) || readOrUndefined(p) === undefined) {
        continue;
      }
      const existing = this.turnChanged.get(p);
      if (!existing || !existing.beforeKnown) {
        this.turnChanged.set(p, { path: p, existedBefore: false, before: undefined, beforeKnown: true, kept: false });
        this.snapshots.set(p, undefined);
      }
    }
    // Files touched via shell (watcher) that we never snapshotted: previous content unknown.
    for (const p of this.touched) {
      if (this.turnChanged.has(p) || this.snapshots.has(p) || isDirectory(p)) {
        continue;
      }
      this.turnChanged.set(p, { path: p, existedBefore: true, before: undefined, beforeKnown: false, kept: false });
    }
    // Drop entries that ended up unchanged.
    for (const [p, cf] of [...this.turnChanged]) {
      if (cf.beforeKnown && readOrUndefined(p) === cf.before) {
        this.turnChanged.delete(p);
      }
    }
    if (this.turnChanged.size > 0) {
      this.lastTurnChanged = [...this.turnChanged.values()];
    }
    this._onDidChange.fire(this.lastTurnChanged);
  }

  get changed(): ChangedFile[] {
    return this.lastTurnChanged;
  }

  snapshot(abs: string): void {
    if (this.snapshots.has(abs)) {
      return;
    }
    this.snapshots.set(abs, readOrUndefined(abs));
  }

  observeToolCall(u: ToolCallUpdate, cwd: string): void {
    if (u.title || u.rawInput) {
      const prev = this.toolMeta.get(u.toolCallId);
      this.toolMeta.set(u.toolCallId, {
        name: (u.title ?? prev?.name ?? '').split(' ')[0],
        kind: u.kind ?? prev?.kind,
        raw: { ...(prev?.raw ?? {}), ...(u.rawInput ?? {}) },
      });
    }
    const meta = this.toolMeta.get(u.toolCallId);
    const name = meta?.name ?? (u.title ?? '').split(' ')[0];
    const kind = u.kind ?? meta?.kind;
    const raw = { ...(meta?.raw ?? {}), ...(u.rawInput ?? {}) };
    const candidates: string[] = [];
    for (const key of ['path', 'file_path', 'filename', 'file']) {
      const v = raw[key];
      if (typeof v === 'string') {
        candidates.push(v);
      }
    }
    // apply_patch carries file names inside the patch text.
    if (name === 'apply_patch' && typeof raw['patch'] === 'string') {
      for (const m of (raw['patch'] as string).matchAll(/^\*\*\* (?:Update|Add|Delete) File: (.+)$/gm)) {
        candidates.push(m[1].trim());
      }
    }
    for (const loc of u.locations ?? []) {
      candidates.push(loc.path);
    }
    for (const c of candidates) {
      const abs = path.isAbsolute(c) ? c : path.join(cwd, c);
      // For a tool_call_update (after execution) of an edit tool we can't snapshot "before";
      // but we will have snapshotted on tool_call / permission_request already.
      const hadSnapshot = this.snapshots.has(abs);
      const fromLocations = (u.locations ?? []).some((l) => l.path === c);
      if (!hadSnapshot && fromLocations && u.status === 'completed') {
        // Reported as changed after the fact (e.g. shell redirect) — we never saw "before".
        if (this.inTurn && !isDirectory(abs)) {
          this.turnChanged.set(abs, { path: abs, existedBefore: false, before: undefined, beforeKnown: false, kept: false });
          this.snapshots.set(abs, readOrUndefined(abs));
          this._onDidChange.fire([...this.turnChanged.values()]);
        }
        continue;
      }
      this.snapshot(abs);
      if (
        (kind === 'edit' || EDIT_TOOLS.has(name) || fromLocations) &&
        u.status === 'completed' &&
        this.inTurn
      ) {
        let before = this.snapshots.get(abs);
        const after = readOrUndefined(abs);
        // edit_file: if our snapshot raced with the write (identical to "after") or is missing,
        // reconstruct the previous content from old_string/new_string.
        if (
          name === 'edit_file' &&
          typeof raw['old_string'] === 'string' &&
          typeof raw['new_string'] === 'string' &&
          after !== undefined &&
          (before === after || before === undefined) &&
          after.includes(raw['new_string'] as string)
        ) {
          before = after.replace(raw['new_string'] as string, raw['old_string'] as string);
          this.snapshots.set(abs, before);
        }
        if (after !== before) {
          this.turnChanged.set(abs, { path: abs, existedBefore: before !== undefined, before, beforeKnown: true, kept: false });
          this._onDidChange.fire([...this.turnChanged.values()]);
        }
      }
    }
  }

  /** Restore a file to its pre-turn state. */
  async undo(abs: string): Promise<void> {
    const cf = this.lastTurnChanged.find((c) => c.path === abs);
    if (!cf) {
      return;
    }
    if (!cf.beforeKnown) {
      // Unknown previous content: only safe action is to leave it. Offer git restore if possible.
      const choice = await vscode.window.showWarningMessage(
        `Zero changed ${path.basename(abs)} through a shell command, so the previous content is unknown. Delete the file?`,
        { modal: true },
        'Delete file',
      );
      if (choice === 'Delete file') {
        await fs.promises.rm(abs, { force: true });
        this.lastTurnChanged = this.lastTurnChanged.filter((c) => c.path !== abs);
        this._onDidChange.fire(this.lastTurnChanged);
      }
      return;
    }
    if (cf.before === undefined) {
      await fs.promises.rm(abs, { force: true });
    } else {
      await fs.promises.writeFile(abs, cf.before, 'utf8');
    }
    this.lastTurnChanged = this.lastTurnChanged.filter((c) => c.path !== abs);
    this.snapshots.set(abs, cf.before);
    this._onDidChange.fire(this.lastTurnChanged);
  }

  async undoAll(): Promise<void> {
    for (const cf of [...this.lastTurnChanged]) {
      await this.undo(cf.path);
    }
  }

  keep(abs?: string): void {
    if (abs) {
      this.lastTurnChanged = this.lastTurnChanged.filter((c) => c.path !== abs);
    } else {
      this.lastTurnChanged = [];
    }
    this._onDidChange.fire(this.lastTurnChanged);
  }

  beforeContent(abs: string): string | undefined {
    return this.lastTurnChanged.find((c) => c.path === abs)?.before ?? this.snapshots.get(abs);
  }
}

const IGNORE_RE = /[\\/](\.git|node_modules|\.zero|dist|out|build|__pycache__|\.venv|venv|target)[\\/]/;

function isDirectory(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function readOrUndefined(p: string): string | undefined {
  try {
    return fs.readFileSync(p, 'utf8');
  } catch {
    return undefined;
  }
}

/** Virtual documents exposing "before" content for diff views. */
export class BeforeContentProvider implements vscode.TextDocumentContentProvider {
  static scheme = 'zero-before';
  constructor(private tracker: ChangeTracker) {}
  provideTextDocumentContent(uri: vscode.Uri): string {
    const abs = uri.path;
    return this.tracker.beforeContent(abs) ?? '';
  }
  static uriFor(abs: string): vscode.Uri {
    return vscode.Uri.from({ scheme: BeforeContentProvider.scheme, path: abs, query: 'before' });
  }
}

export async function openDiff(abs: string, tracker: ChangeTracker): Promise<void> {
  const before = BeforeContentProvider.uriFor(abs);
  const after = vscode.Uri.file(abs);
  const title = `${path.basename(abs)} (Zero: before ↔ after)`;
  const existsNow = fs.existsSync(abs);
  if (!existsNow) {
    // Deleted: show before only
    await vscode.window.showTextDocument(before, { preview: true });
    return;
  }
  if (tracker.beforeContent(abs) === undefined) {
    // New file (or unknown previous content): try git HEAD diff, else plain open.
    const gitUri = await gitHeadUri(after);
    if (gitUri) {
      await vscode.commands.executeCommand('vscode.diff', gitUri, after, `${path.basename(abs)} (HEAD ↔ working tree)`, { preview: true });
      return;
    }
    await vscode.window.showTextDocument(after, { preview: true });
    return;
  }
  await vscode.commands.executeCommand('vscode.diff', before, after, title, { preview: true });
}

async function gitHeadUri(file: vscode.Uri): Promise<vscode.Uri | undefined> {
  try {
    const gitExt = vscode.extensions.getExtension<any>('vscode.git');
    if (!gitExt) {
      return undefined;
    }
    const api = (gitExt.isActive ? gitExt.exports : await gitExt.activate()).getAPI(1);
    const repo = api.getRepository(file);
    if (!repo) {
      return undefined;
    }
    // Only meaningful if the file is tracked.
    const status = repo.state.workingTreeChanges.find((c: any) => c.uri.fsPath === file.fsPath);
    if (!status || status.status === 7 /* UNTRACKED */) {
      return undefined;
    }
    return api.toGitUri(file, 'HEAD');
  } catch {
    return undefined;
  }
}
