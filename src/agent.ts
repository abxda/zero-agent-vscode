import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { EventEmitter } from 'events';
import { AcpClient, RpcError } from './acp/client';
import {
  ContentBlock,
  RequestPermissionParams,
  RequestPermissionResult,
  SessionConfigOption,
  SessionModeState,
  SessionNotification,
  SessionUpdate,
  ToolCallUpdate,
  StopReason,
} from './acp/types';
import { ChangeTracker } from './changes';

export interface AgentState {
  ready: boolean;
  running: boolean;
  sessionId?: string;
  cwd?: string;
  agentVersion?: string;
  modes?: SessionModeState;
  configOptions?: SessionConfigOption[];
  model?: string;
  provider?: string;
  error?: string;
}

export interface PermissionPrompt {
  requestId: number;
  params: RequestPermissionParams;
}

/**
 * ZeroAgent owns the `zero acp` process, the active session and
 * per-turn bookkeeping. The chat view subscribes to its events.
 *
 * Events:
 *  - 'state' (AgentState)
 *  - 'update' (SessionUpdate)
 *  - 'permission' (PermissionPrompt)
 *  - 'permissionResolved' (requestId)
 *  - 'turnStart' () / 'turnEnd' (StopReason | 'error', errorMessage?)
 *  - 'log' (string)
 */
export class ZeroAgent extends EventEmitter {
  private client: AcpClient | undefined;
  private state: AgentState = { ready: false, running: false };
  private permissionSeq = 1;
  private pendingPermissions = new Map<number, (r: RequestPermissionResult) => void>();
  readonly changes = new ChangeTracker();
  readonly output: vscode.OutputChannel;
  private restarting = false;
  /** Optional gate awaited before the very first start (e.g. vLLM provider sync). */
  startupGate: Promise<void> | undefined;

  constructor(private context: vscode.ExtensionContext) {
    super();
    this.output = vscode.window.createOutputChannel('Zero Agent');
  }

  getState(): AgentState {
    return { ...this.state };
  }

  get sessionId(): string | undefined {
    return this.state.sessionId;
  }

  get running(): boolean {
    return this.state.running;
  }

  get workspaceRoot(): string | undefined {
    return this.state.cwd ?? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  }

  log(line: string): void {
    this.output.appendLine(`[${new Date().toISOString()}] ${line}`);
    this.emit('log', line);
  }

  private setState(patch: Partial<AgentState>): void {
    this.state = { ...this.state, ...patch };
    vscode.commands.executeCommand('setContext', 'zero.turnRunning', !!this.state.running);
    this.emit('state', this.getState());
  }

  // ---- lifecycle ----

  async ensureStarted(): Promise<void> {
    if (this.client?.alive) {
      return;
    }
    await this.start();
  }

  async start(): Promise<void> {
    if (this.startupGate) {
      const gate = this.startupGate;
      this.startupGate = undefined;
      try {
        await Promise.race([gate, new Promise<void>((r) => setTimeout(r, 10_000))]);
      } catch {
        /* ignore */
      }
    }
    const cfg = vscode.workspace.getConfiguration('zero');
    const cwd = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (!cwd) {
      this.setState({ ready: false, error: 'Open a folder first — Zero needs a workspace to work in.' });
      return;
    }
    const command = cfg.get<string>('path', 'zero');
    const env = cfg.get<Record<string, string>>('env', {});
    const client = new AcpClient({ command, cwd, env, log: (l) => this.log(l) });
    this.client = client;
    this.setState({ ready: false, running: false, sessionId: undefined, cwd, error: undefined });

    client.on('update', (n: SessionNotification) => this.onUpdate(n));
    client.on('exit', (code: number) => {
      this.log(`agent exited (${code})`);
      if (this.client === client) {
        this.client = undefined;
        const wasRunning = this.state.running;
        this.setState({
          ready: false,
          running: false,
          error: this.state.error ?? `zero acp exited with code ${code}. Use "Zero: Restart Agent".`,
        });
        if (wasRunning) {
          this.emit('turnEnd', 'error', 'agent process exited');
        }
        for (const [id, resolve] of this.pendingPermissions) {
          resolve({ outcome: { outcome: 'cancelled' } });
          this.emit('permissionResolved', id);
        }
        this.pendingPermissions.clear();
      }
    });
    client.onPermissionRequest = (params) => this.onPermissionRequest(params);

    try {
      client.start();
      const init = await client.initResult;
      this.log(`initialized: agent=${init.agentInfo?.name} ${init.agentInfo?.version ?? ''} (ACP v${init.protocolVersion})`);
      if (init.protocolVersion !== 1) {
        this.log(`warning: agent negotiated ACP protocol v${init.protocolVersion}, this extension was built for v1 — some features may not work; consider "Zero: Install Pinned Zero" to use the tested version.`);
      }
      this.setState({ agentVersion: init.agentInfo?.version });
      await this.newSession();
    } catch (e) {
      const msg = (e as Error).message;
      this.log(`start failed: ${msg}`);
      let hint = msg;
      if (/ENOENT/.test(msg)) {
        hint = `Could not find the \`zero\` binary ("${command}"). Install it with: npm install -g @gitlawb/zero  (or set "zero.path").`;
      }
      this.setState({ ready: false, error: hint });
    }
  }

  async restart(): Promise<void> {
    if (this.restarting) {
      return;
    }
    this.restarting = true;
    try {
      this.client?.stop();
      this.client = undefined;
      await this.start();
    } finally {
      this.restarting = false;
    }
  }

  dispose(): void {
    this.client?.stop();
    this.client = undefined;
  }

  // ---- sessions ----

  async newSession(): Promise<void> {
    if (!this.client?.alive) {
      await this.start();
      return;
    }
    const cwd = this.state.cwd!;
    this.changes.reset();
    const res = await this.client.newSession(cwd);
    this.log(`session ${res.sessionId}`);
    this.applySessionInfo(res.sessionId, res.configOptions, res.modes);
    await this.applyDefaultMode();
  }

  async loadSession(sessionId: string): Promise<void> {
    await this.ensureStarted();
    if (!this.client?.alive) {
      return;
    }
    const cwd = this.state.cwd!;
    this.changes.reset();
    const res = await this.client.loadSession(sessionId, cwd);
    this.applySessionInfo(sessionId, res.configOptions, res.modes);
  }

  private applySessionInfo(
    sessionId: string,
    configOptions?: SessionConfigOption[],
    modes?: SessionModeState,
  ): void {
    const modelOpt = configOptions?.find((o) => o.id === 'model' || o.category === 'model');
    this.setState({
      ready: true,
      running: false,
      sessionId,
      configOptions,
      modes,
      model: modelOpt?.currentValue ?? this.state.model,
      error: undefined,
    });
  }

  private async applyDefaultMode(): Promise<void> {
    const wanted = vscode.workspace.getConfiguration('zero').get<string>('defaultMode', '');
    if (!wanted || !this.state.modes) {
      return;
    }
    if (this.state.modes.availableModes.some((m) => m.id === wanted) && this.state.modes.currentModeId !== wanted) {
      await this.setMode(wanted);
    }
  }

  async setMode(modeId: string): Promise<void> {
    if (!this.client?.alive || !this.state.sessionId) {
      return;
    }
    await this.client.setMode(this.state.sessionId, modeId);
    const modes = this.state.modes
      ? { ...this.state.modes, currentModeId: modeId }
      : undefined;
    this.setState({ modes });
  }

  async setModel(model: string): Promise<void> {
    if (!this.client?.alive || !this.state.sessionId) {
      return;
    }
    const hasConfig = this.state.configOptions?.some((o) => o.id === 'model');
    try {
      if (hasConfig) {
        const r = await this.client.setConfigOption(this.state.sessionId, 'model', model);
        const modelOpt = r.configOptions?.find((o) => o.id === 'model');
        this.setState({ configOptions: r.configOptions, model: modelOpt?.currentValue ?? model });
      } else {
        const r = await this.client.setModel(this.state.sessionId, model);
        this.setState({ model: r.model });
      }
    } catch (e) {
      throw new Error(`Could not set model: ${(e as Error).message}`);
    }
  }

  // ---- turns ----

  async prompt(blocks: ContentBlock[]): Promise<void> {
    await this.ensureStarted();
    if (!this.client?.alive || !this.state.sessionId) {
      throw new Error(this.state.error ?? 'Agent not ready');
    }
    if (this.state.running) {
      throw new Error('A turn is already running. Stop it first.');
    }
    this.changes.beginTurn();
    this.setState({ running: true });
    this.emit('turnStart');
    try {
      const res = await this.client.prompt(this.state.sessionId, blocks);
      this.setState({ running: false });
      this.emit('turnEnd', res.stopReason as StopReason);
    } catch (e) {
      this.setState({ running: false });
      const msg = e instanceof RpcError ? `${e.message}` : (e as Error).message;
      this.log(`turn error: ${msg}`);
      this.emit('turnEnd', 'error', msg);
    } finally {
      this.changes.endTurn();
    }
  }

  cancel(): void {
    if (this.client?.alive && this.state.sessionId && this.state.running) {
      this.client.cancel(this.state.sessionId);
    }
  }

  // ---- incoming ----

  private onUpdate(n: SessionNotification): void {
    if (n.sessionId !== this.state.sessionId) {
      return;
    }
    const u = n.update as SessionUpdate;
    if ('sessionUpdate' in u && (u.sessionUpdate === 'tool_call' || u.sessionUpdate === 'tool_call_update')) {
      this.changes.observeToolCall(u as ToolCallUpdate, this.state.cwd!);
    }
    if ('sessionUpdate' in u && u.sessionUpdate === 'current_mode_update') {
      const modes = this.state.modes
        ? { ...this.state.modes, currentModeId: (u as any).currentModeId }
        : undefined;
      this.setState({ modes });
    }
    this.emit('update', u);
  }

  private onPermissionRequest(params: RequestPermissionParams): Promise<RequestPermissionResult> {
    // Snapshot the target file *before* a write tool runs, so we can diff/undo.
    this.changes.observeToolCall(params.toolCall, this.state.cwd!);
    const requestId = this.permissionSeq++;
    return new Promise<RequestPermissionResult>((resolve) => {
      this.pendingPermissions.set(requestId, resolve);
      this.emit('permission', { requestId, params } as PermissionPrompt);
    });
  }

  resolvePermission(requestId: number, optionId: string | null): void {
    const resolve = this.pendingPermissions.get(requestId);
    if (!resolve) {
      return;
    }
    this.pendingPermissions.delete(requestId);
    resolve(optionId ? { outcome: { outcome: 'selected', optionId } } : { outcome: { outcome: 'cancelled' } });
    this.emit('permissionResolved', requestId);
  }

  // ---- helpers ----

  resolvePath(p: string): string {
    if (path.isAbsolute(p)) {
      return p;
    }
    return path.join(this.workspaceRoot ?? '', p);
  }

  fileExists(p: string): boolean {
    try {
      return fs.existsSync(this.resolvePath(p));
    } catch {
      return false;
    }
  }
}
