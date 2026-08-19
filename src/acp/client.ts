import { ChildProcess, spawn } from 'child_process';
import { EventEmitter } from 'events';
import * as os from 'os';
import * as path from 'path';
import { resolveZeroBinary, getManagedBinary } from '../binary';
import * as fs from 'fs';
import {
  InitializeResult,
  LoadSessionResult,
  NewSessionResult,
  PromptResult,
  RequestPermissionParams,
  RequestPermissionResult,
  SessionConfigOption,
  SessionNotification,
  ContentBlock,
} from './types';

type Pending = { resolve: (v: unknown) => void; reject: (e: Error) => void };

export interface AcpClientOptions {
  command: string;
  cwd: string;
  env?: NodeJS.ProcessEnv;
  log?: (line: string) => void;
}

export class RpcError extends Error {
  constructor(public code: number, message: string, public data?: unknown) {
    super(message);
  }
}

/**
 * Minimal JSON-RPC 2.0 client over newline-delimited JSON on stdio,
 * driving `zero acp`. Handles agent->client requests (permissions, fs).
 */
export class AcpClient extends EventEmitter {
  private proc: ChildProcess | undefined;
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private buffer = '';
  private closed = false;
  readonly initResult: Promise<InitializeResult>;
  private resolveInit!: (r: InitializeResult) => void;
  private rejectInit!: (e: Error) => void;

  /** Handler the host registers to answer permission requests. */
  onPermissionRequest: ((p: RequestPermissionParams) => Promise<RequestPermissionResult>) | undefined;

  constructor(private opts: AcpClientOptions) {
    super();
    this.initResult = new Promise<InitializeResult>((res, rej) => {
      this.resolveInit = res;
      this.rejectInit = rej;
    });
  }

  get pid(): number | undefined {
    return this.proc?.pid;
  }

  get alive(): boolean {
    return !!this.proc && !this.closed;
  }

  static resolveBinary(configured: string): string {
    return resolveZeroBinary(configured);
  }

  start(): void {
    const env = { ...process.env, ...(this.opts.env ?? {}) };
    // Make sure ~/.local/bin is on PATH for the child as well (npm -g --prefix ~/.local installs).
    const localBin = path.join(os.homedir(), '.local', 'bin');
    env.PATH = `${localBin}${path.delimiter}${env.PATH ?? ''}`;
    const bin = AcpClient.resolveBinary(this.opts.command);
    const managed = getManagedBinary();
    if (managed && bin === managed) {
      // Managed install: its dir holds the sandbox helpers (zero-linux-sandbox, …).
      env.PATH = `${path.dirname(managed)}${path.delimiter}${env.PATH}`;
    }
    this.log(`spawning: ${bin} acp (cwd=${this.opts.cwd})`);
    const proc = spawn(bin, ['acp'], {
      cwd: this.opts.cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.proc = proc;
    proc.stdout!.setEncoding('utf8');
    proc.stdout!.on('data', (chunk: string) => this.onData(chunk));
    proc.stderr!.setEncoding('utf8');
    proc.stderr!.on('data', (chunk: string) => {
      for (const line of chunk.split('\n')) {
        if (line.trim()) {
          this.log(`[zero] ${line}`);
          this.emit('stderr', line);
        }
      }
    });
    proc.on('error', (err) => {
      this.log(`process error: ${err.message}`);
      this.failAll(err);
      this.closed = true;
      this.emit('exit', -1, err);
    });
    proc.on('exit', (code, signal) => {
      this.log(`process exited code=${code} signal=${signal}`);
      this.closed = true;
      this.failAll(new Error(`zero acp exited (code ${code ?? signal})`));
      this.emit('exit', code ?? -1);
    });

    this.request<InitializeResult>('initialize', {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: 'zero-agent-vscode', version: '0.1.0' },
    }).then(this.resolveInit, this.rejectInit);
  }

  stop(): void {
    if (this.proc && !this.closed) {
      try {
        this.proc.stdin?.end();
      } catch {
        /* ignore */
      }
      const p = this.proc;
      setTimeout(() => {
        if (!this.closed) {
          p.kill('SIGTERM');
        }
      }, 300);
      setTimeout(() => {
        if (!this.closed) {
          p.kill('SIGKILL');
        }
      }, 2000);
    }
  }

  // ---- public API ----

  newSession(cwd: string, additionalDirectories?: string[]): Promise<NewSessionResult> {
    return this.request('session/new', { cwd, mcpServers: [], additionalDirectories });
  }

  loadSession(sessionId: string, cwd: string): Promise<LoadSessionResult> {
    return this.request('session/load', { sessionId, cwd, mcpServers: [] });
  }

  prompt(sessionId: string, blocks: ContentBlock[]): Promise<PromptResult> {
    return this.request('session/prompt', { sessionId, prompt: blocks });
  }

  cancel(sessionId: string): void {
    this.notify('session/cancel', { sessionId });
  }

  setMode(sessionId: string, modeId: string): Promise<unknown> {
    return this.request('session/set_mode', { sessionId, modeId });
  }

  setConfigOption(
    sessionId: string,
    configId: string,
    value: string,
  ): Promise<{ configOptions: SessionConfigOption[] }> {
    return this.request('session/set_config_option', { sessionId, configId, value });
  }

  setModel(sessionId: string, model: string): Promise<{ model: string }> {
    return this.request('_zero/set_model', { sessionId, model });
  }

  // ---- transport ----

  private log(line: string): void {
    this.opts.log?.(line);
  }

  private write(obj: unknown): void {
    if (!this.proc || this.closed) {
      throw new Error('zero acp is not running');
    }
    this.proc.stdin!.write(JSON.stringify(obj) + '\n');
  }

  request<T>(method: string, params: unknown): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      try {
        this.write({ jsonrpc: '2.0', id, method, params });
      } catch (e) {
        this.pending.delete(id);
        reject(e as Error);
      }
    });
  }

  notify(method: string, params: unknown): void {
    try {
      this.write({ jsonrpc: '2.0', method, params });
    } catch (e) {
      this.log(`notify failed: ${(e as Error).message}`);
    }
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    let idx: number;
    while ((idx = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, idx).trim();
      this.buffer = this.buffer.slice(idx + 1);
      if (!line) {
        continue;
      }
      let msg: any;
      try {
        msg = JSON.parse(line);
      } catch {
        this.log(`non-JSON line from agent: ${line.slice(0, 200)}`);
        continue;
      }
      this.dispatch(msg);
    }
  }

  private dispatch(msg: any): void {
    // Response
    if (msg.id !== undefined && msg.method === undefined) {
      const p = this.pending.get(msg.id);
      if (!p) {
        return;
      }
      this.pending.delete(msg.id);
      if (msg.error) {
        p.reject(new RpcError(msg.error.code, msg.error.message, msg.error.data));
      } else {
        p.resolve(msg.result);
      }
      return;
    }
    // Notification
    if (msg.id === undefined && msg.method) {
      if (msg.method === 'session/update') {
        this.emit('update', msg.params as SessionNotification);
      } else {
        this.emit('notification', msg.method, msg.params);
      }
      return;
    }
    // Request from agent -> client
    if (msg.id !== undefined && msg.method) {
      this.handleAgentRequest(msg.id, msg.method, msg.params);
    }
  }

  private async handleAgentRequest(id: number | string, method: string, params: any): Promise<void> {
    try {
      let result: unknown;
      switch (method) {
        case 'session/request_permission': {
          if (!this.onPermissionRequest) {
            result = { outcome: { outcome: 'cancelled' } } as RequestPermissionResult;
          } else {
            result = await this.onPermissionRequest(params as RequestPermissionParams);
          }
          break;
        }
        case 'fs/read_text_file': {
          const text = await fs.promises.readFile(params.path, 'utf8');
          result = { content: text };
          break;
        }
        case 'fs/write_text_file': {
          await fs.promises.writeFile(params.path, params.content, 'utf8');
          result = {};
          break;
        }
        default:
          this.write({ jsonrpc: '2.0', id, error: { code: -32601, message: `method not found: ${method}` } });
          return;
      }
      this.write({ jsonrpc: '2.0', id, result });
    } catch (e) {
      this.write({ jsonrpc: '2.0', id, error: { code: -32603, message: (e as Error).message } });
    }
  }

  private failAll(err: Error): void {
    for (const [, p] of this.pending) {
      p.reject(err);
    }
    this.pending.clear();
    this.rejectInit(err);
  }
}
