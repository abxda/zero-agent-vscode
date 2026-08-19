import * as vscode from 'vscode';
import * as path from 'path';
import { ZeroAgent, PermissionPrompt, AgentState } from './agent';
import { ContentBlock, SessionUpdate, StopReason } from './acp/types';
import { ChangedFile, openDiff } from './changes';
import { instructionAttachments, loadPromptFiles, expandPromptVariables, PromptFile } from './instructions';

export interface Attachment {
  id: string;
  kind: 'file' | 'selection' | 'text' | 'instructions';
  label: string;
  path?: string;
  startLine?: number;
  endLine?: number;
  text?: string;
  languageId?: string;
}

type ToWebview =
  | { type: 'state'; state: AgentState; workspaceRoot?: string }
  | { type: 'userMessage'; text: string; attachments: Attachment[] }
  | { type: 'update'; update: SessionUpdate }
  | { type: 'permission'; requestId: number; toolCall: unknown; options: unknown[] }
  | { type: 'permissionResolved'; requestId: number }
  | { type: 'turnStart' }
  | { type: 'turnEnd'; stopReason: StopReason | 'error'; error?: string }
  | { type: 'changes'; files: { path: string; rel: string; existedBefore: boolean; beforeKnown: boolean }[] }
  | { type: 'attachments'; items: Attachment[] }
  | { type: 'notice'; text: string; level?: 'info' | 'warn' | 'error' }
  | { type: 'clear' }
  | { type: 'setInput'; text: string; submit?: boolean }
  | { type: 'focus' }
  | { type: 'config'; showThinking: boolean }
  | { type: 'promptFiles'; items: { name: string; description?: string }[] };

export class ChatViewProvider implements vscode.WebviewViewProvider {
  static readonly viewType = 'zero.chatView';
  private view: vscode.WebviewView | undefined;
  private attachments: Attachment[] = [];
  private attachSeq = 1;
  private queuedMessages: ToWebview[] = [];
  private webviewReady = false;
  private pendingPrompt: { text: string; attachments: Attachment[] } | undefined;
  /** Instruction files already sent in this session (Zero replays history, so send each once). */
  private sentInstructions = new Set<string>();
  private sentInstructionsSession: string | undefined;

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly agent: ZeroAgent,
  ) {
    agent.on('state', (s: AgentState) => this.post({ type: 'state', state: s, workspaceRoot: agent.workspaceRoot }));
    agent.on('update', (u: SessionUpdate) => this.post({ type: 'update', update: u }));
    agent.on('permission', (p: PermissionPrompt) =>
      this.post({ type: 'permission', requestId: p.requestId, toolCall: p.params.toolCall, options: p.params.options }),
    );
    agent.on('permissionResolved', (id: number) => this.post({ type: 'permissionResolved', requestId: id }));
    agent.on('turnStart', () => this.post({ type: 'turnStart' }));
    agent.on('turnEnd', (reason: StopReason | 'error', error?: string) => {
      this.post({ type: 'turnEnd', stopReason: reason, error });
      this.postChanges(agent.changes.changed);
    });
    agent.changes.onDidChange((files) => this.postChanges(files));
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('zero.showThinking')) {
        this.postConfig();
      }
    });
    try {
      const w = vscode.workspace.createFileSystemWatcher('**/.github/{prompts,instructions,instrutions}/*.md');
      const refresh = () => this.postPromptFiles();
      w.onDidCreate(refresh);
      w.onDidDelete(refresh);
      w.onDidChange(refresh);
      context.subscriptions.push(w);
    } catch {
      /* ignore */
    }
  }

  private promptFiles(): PromptFile[] {
    const root = this.agent.workspaceRoot;
    if (!root || !vscode.workspace.getConfiguration('zero').get<boolean>('copilotInstructions', true)) {
      return [];
    }
    return loadPromptFiles(root);
  }

  postPromptFiles(): void {
    this.post({ type: 'promptFiles', items: this.promptFiles().map((p) => ({ name: p.name, description: p.description })) });
  }

  // ---- webview lifecycle ----

  resolveWebviewView(webviewView: vscode.WebviewView): void {
    this.view = webviewView;
    this.webviewReady = false;
    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(this.context.extensionUri, 'dist'), vscode.Uri.joinPath(this.context.extensionUri, 'media')],
    };
    webviewView.webview.html = this.html(webviewView.webview);
    webviewView.webview.onDidReceiveMessage((m) => this.onMessage(m));
    webviewView.onDidDispose(() => {
      this.view = undefined;
      this.webviewReady = false;
    });
  }

  private html(webview: vscode.Webview): string {
    const script = webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'dist', 'webview.js'));
    const style = webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'media', 'main.css'));
    const codicons = webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'media', 'codicon.css'));
    const nonce = String(Math.random()).slice(2) + Date.now().toString(36);
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; font-src ${webview.cspSource}; img-src ${webview.cspSource} data: https:; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link href="${codicons}" rel="stylesheet">
<link href="${style}" rel="stylesheet">
<title>Zero Chat</title>
</head>
<body>
<div id="app"></div>
<script nonce="${nonce}" src="${script}"></script>
</body>
</html>`;
  }

  private post(msg: ToWebview): void {
    if (this.view && this.webviewReady) {
      this.view.webview.postMessage(msg);
    } else {
      this.queuedMessages.push(msg);
      if (this.queuedMessages.length > 2000) {
        this.queuedMessages.shift();
      }
    }
  }

  private postConfig(): void {
    this.post({ type: 'config', showThinking: vscode.workspace.getConfiguration('zero').get<boolean>('showThinking', true) });
  }

  private postChanges(files: ChangedFile[]): void {
    const root = this.agent.workspaceRoot ?? '';
    this.post({
      type: 'changes',
      files: files.map((f) => ({ path: f.path, rel: path.relative(root, f.path) || f.path, existedBefore: f.existedBefore, beforeKnown: f.beforeKnown })),
    });
  }

  async reveal(): Promise<void> {
    await vscode.commands.executeCommand('zero.chatView.focus');
    this.post({ type: 'focus' });
  }

  // ---- messages from webview ----

  private async onMessage(m: any): Promise<void> {
    switch (m.type) {
      case 'ready': {
        this.webviewReady = true;
        this.postConfig();
        this.post({ type: 'state', state: this.agent.getState(), workspaceRoot: this.agent.workspaceRoot });
        this.post({ type: 'attachments', items: this.attachments });
        this.postPromptFiles();
        const q = this.queuedMessages;
        this.queuedMessages = [];
        for (const msg of q) {
          this.view?.webview.postMessage(msg);
        }
        if (!this.agent.getState().ready && !this.agent.getState().error) {
          void this.agent.ensureStarted();
        }
        if (this.pendingPrompt) {
          const p = this.pendingPrompt;
          this.pendingPrompt = undefined;
          void this.send(p.text, p.attachments);
        }
        break;
      }
      case 'send':
        await this.send(String(m.text ?? ''));
        break;
      case 'promptFile': {
        const pf = this.promptFiles().find((p) => p.name === m.name);
        if (!pf) {
          this.notice(`Prompt file /${m.name} not found`, 'warn');
          break;
        }
        const input = String(m.input ?? '').trim();
        const body = expandPromptVariables(pf.body, input);
        await this.send(body, [], `/${pf.name}${input ? ' ' + input : ''}`);
        break;
      }
      case 'cancel':
        this.agent.cancel();
        break;
      case 'permission':
        this.agent.resolvePermission(Number(m.requestId), m.optionId ?? null);
        break;
      case 'openFile':
        await this.openFile(String(m.path), m.line);
        break;
      case 'openDiff':
        await openDiff(this.agent.resolvePath(String(m.path)), this.agent.changes);
        break;
      case 'undo':
        if (m.path) {
          await this.agent.changes.undo(String(m.path));
        } else {
          await this.agent.changes.undoAll();
        }
        break;
      case 'keep':
        this.agent.changes.keep(m.path ? String(m.path) : undefined);
        break;
      case 'newChat':
        await vscode.commands.executeCommand('zero.newChat');
        break;
      case 'history':
        await vscode.commands.executeCommand('zero.history');
        break;
      case 'selectModel':
        await vscode.commands.executeCommand('zero.selectModel');
        break;
      case 'selectMode':
        await vscode.commands.executeCommand('zero.selectMode');
        break;
      case 'selectProvider':
        await vscode.commands.executeCommand('zero.selectProvider');
        break;
      case 'configureProvider':
        await vscode.commands.executeCommand('zero.configureProvider');
        break;
      case 'restart':
        await this.agent.restart();
        break;
      case 'setMode':
        try {
          await this.agent.setMode(String(m.modeId));
        } catch (e) {
          this.notice((e as Error).message, 'error');
        }
        break;
      case 'setModel':
        try {
          await this.agent.setModel(String(m.model));
        } catch (e) {
          this.notice((e as Error).message, 'error');
        }
        break;
      case 'attach':
        if (m.kind === 'file') {
          this.attachActiveFile();
        } else if (m.kind === 'selection') {
          this.attachSelection();
        } else if (m.kind === 'pick') {
          await this.attachPickedFile();
        }
        break;
      case 'removeAttachment':
        this.attachments = this.attachments.filter((a) => a.id !== m.id);
        this.post({ type: 'attachments', items: this.attachments });
        break;
      case 'clearAttachments':
        this.attachments = [];
        this.post({ type: 'attachments', items: this.attachments });
        break;
      case 'openSettings':
        await vscode.commands.executeCommand('workbench.action.openSettings', 'zero');
        break;
      case 'showOutput':
        this.agent.output.show(true);
        break;
      case 'copy':
        await vscode.env.clipboard.writeText(String(m.text ?? ''));
        break;
      case 'insertAtCursor': {
        const ed = vscode.window.activeTextEditor;
        if (ed) {
          await ed.edit((b) => b.replace(ed.selection, String(m.text ?? '')));
        }
        break;
      }
      case 'applyToFile': {
        await this.applyCodeBlock(String(m.text ?? ''), m.lang);
        break;
      }
    }
  }

  notice(text: string, level: 'info' | 'warn' | 'error' = 'info'): void {
    this.post({ type: 'notice', text, level });
  }

  clear(): void {
    this.attachments = [];
    this.post({ type: 'clear' });
    this.post({ type: 'attachments', items: this.attachments });
  }

  setInput(text: string, submit = false): void {
    this.post({ type: 'setInput', text, submit });
  }

  // ---- attachments ----

  attachActiveFile(uri?: vscode.Uri): void {
    const target = uri ?? vscode.window.activeTextEditor?.document.uri;
    if (!target || target.scheme !== 'file') {
      this.notice('No file to attach.', 'warn');
      return;
    }
    const rel = vscode.workspace.asRelativePath(target, false);
    if (this.attachments.some((a) => a.kind === 'file' && a.path === target.fsPath)) {
      return;
    }
    this.attachments.push({ id: `a${this.attachSeq++}`, kind: 'file', label: rel, path: target.fsPath });
    this.post({ type: 'attachments', items: this.attachments });
  }

  attachSelection(): void {
    const ed = vscode.window.activeTextEditor;
    if (!ed || ed.selection.isEmpty) {
      this.notice('Select some code first.', 'warn');
      return;
    }
    const att = selectionAttachment(ed, `a${this.attachSeq++}`);
    this.attachments.push(att);
    this.post({ type: 'attachments', items: this.attachments });
  }

  async attachPickedFile(): Promise<void> {
    const picked = await vscode.window.showOpenDialog({ canSelectMany: true, openLabel: 'Attach to chat' });
    for (const u of picked ?? []) {
      this.attachActiveFile(u);
    }
  }

  // ---- sending ----

  /** Send from a command (may be called before the webview exists). */
  async sendFromCommand(text: string, attachments: Attachment[] = []): Promise<void> {
    await this.reveal();
    if (!this.webviewReady) {
      this.pendingPrompt = { text, attachments };
      return;
    }
    await this.send(text, attachments);
  }

  private async send(text: string, extra: Attachment[] = [], displayText?: string): Promise<void> {
    const trimmed = text.trim();
    if (!trimmed) {
      return;
    }
    if (this.agent.running) {
      this.notice('A turn is already running — stop it first (Esc).', 'warn');
      return;
    }
    const cfg = vscode.workspace.getConfiguration('zero');
    const atts = [...this.attachments, ...extra];
    // Auto-attach the current selection (Copilot-style implicit context).
    if (cfg.get<boolean>('autoAttachSelection', true)) {
      const ed = vscode.window.activeTextEditor;
      if (ed && !ed.selection.isEmpty && !atts.some((a) => a.kind === 'selection')) {
        atts.push(selectionAttachment(ed, `auto${this.attachSeq++}`));
      }
    }
    // Copilot customization: .github/copilot-instructions.md + .github/instructions/*.instructions.md
    if (cfg.get<boolean>('copilotInstructions', true) && this.agent.workspaceRoot) {
      const files = atts.map((a) => a.path).filter((p): p is string => !!p);
      const ed = vscode.window.activeTextEditor;
      if (ed && ed.document.uri.scheme === 'file') {
        files.push(ed.document.uri.fsPath);
      }
      if (this.sentInstructionsSession !== this.agent.sessionId) {
        this.sentInstructions.clear();
        this.sentInstructionsSession = this.agent.sessionId;
      }
      for (const inst of instructionAttachments(this.agent.workspaceRoot, files)) {
        const key = `${inst.id}:${inst.text?.length ?? 0}`;
        if (!atts.some((a) => a.id === inst.id) && !this.sentInstructions.has(key)) {
          atts.push(inst);
          this.sentInstructions.add(key);
        }
      }
    }
    this.post({ type: 'userMessage', text: displayText ?? trimmed, attachments: atts });
    this.attachments = [];
    this.post({ type: 'attachments', items: [] });

    const blocks = buildPromptBlocks(trimmed, atts, cfg.get<string>('systemHint', ''), this.agent.workspaceRoot);
    try {
      await this.agent.prompt(blocks);
    } catch (e) {
      this.post({ type: 'turnEnd', stopReason: 'error', error: (e as Error).message });
    }
  }

  private async openFile(p: string, line?: number): Promise<void> {
    const abs = this.agent.resolvePath(p);
    try {
      const doc = await vscode.workspace.openTextDocument(abs);
      const ed = await vscode.window.showTextDocument(doc, { preview: true });
      if (typeof line === 'number' && line > 0) {
        const pos = new vscode.Position(line - 1, 0);
        ed.selection = new vscode.Selection(pos, pos);
        ed.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenter);
      }
    } catch {
      this.notice(`Cannot open ${p}`, 'warn');
    }
  }

  private async applyCodeBlock(code: string, _lang?: string): Promise<void> {
    const ed = vscode.window.activeTextEditor;
    if (!ed) {
      this.notice('Open a file to apply the code block into.', 'warn');
      return;
    }
    if (!ed.selection.isEmpty) {
      await ed.edit((b) => b.replace(ed.selection, code));
      return;
    }
    const pick = await vscode.window.showQuickPick(
      [
        { label: 'Insert at cursor', id: 'cursor' },
        { label: 'Replace whole file', id: 'file' },
      ],
      { placeHolder: 'Apply code block…' },
    );
    if (!pick) {
      return;
    }
    await ed.edit((b) => {
      if (pick.id === 'file') {
        const full = new vscode.Range(0, 0, ed.document.lineCount, 0);
        b.replace(full, code);
      } else {
        b.insert(ed.selection.active, code);
      }
    });
  }
}

export function selectionAttachment(ed: vscode.TextEditor, id: string): Attachment {
  const sel = ed.selection;
  const rel = vscode.workspace.asRelativePath(ed.document.uri, false);
  return {
    id,
    kind: 'selection',
    label: `${rel}:${sel.start.line + 1}-${sel.end.line + 1}`,
    path: ed.document.uri.fsPath,
    startLine: sel.start.line + 1,
    endLine: sel.end.line + 1,
    text: ed.document.getText(sel),
    languageId: ed.document.languageId,
  };
}

export function buildPromptBlocks(
  userText: string,
  attachments: Attachment[],
  systemHint: string,
  workspaceRoot?: string,
): ContentBlock[] {
  const parts: string[] = [];
  if (systemHint.trim()) {
    parts.push(systemHint.trim());
  }
  const instructions = attachments.filter((a) => a.kind === 'instructions');
  if (instructions.length) {
    const blk: string[] = ['<instructions>', 'Follow these project instructions (from the repository\'s Copilot customization files):'];
    for (const a of instructions) {
      blk.push(`\n### ${a.label}\n${a.text ?? ''}`);
    }
    blk.push('</instructions>');
    parts.push(blk.join('\n'));
  }
  const contextAtts = attachments.filter((a) => a.kind !== 'instructions');
  if (contextAtts.length) {
    const ctx: string[] = ['<context>'];
    for (const a of contextAtts) {
      const rel = a.path && workspaceRoot ? path.relative(workspaceRoot, a.path) : a.path ?? '';
      if (a.kind === 'file') {
        ctx.push(`- The user attached the file \`${rel}\`. Read it with your tools if you need its contents.`);
      } else if (a.kind === 'selection') {
        const fence = '```';
        ctx.push(
          `- Selected code from \`${rel}\` (lines ${a.startLine}-${a.endLine}):\n${fence}${a.languageId ?? ''}\n${a.text ?? ''}\n${fence}`,
        );
      } else if (a.kind === 'text') {
        ctx.push(`- ${a.label}:\n${a.text ?? ''}`);
      }
    }
    ctx.push('</context>');
    parts.push(ctx.join('\n'));
  }
  parts.push(userText);
  return [{ type: 'text', text: parts.join('\n\n') }];
}
