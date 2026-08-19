import * as vscode from 'vscode';
import { execFile } from 'child_process';
import * as os from 'os';
import * as path from 'path';
import { AcpClient } from './acp/client';
import { getManagedBinary } from './binary';

export interface ProviderInfo {
  name: string;
  providerKind: string;
  baseUrl?: string;
  model: string;
  apiModel?: string;
  active: boolean;
  apiKeySet?: boolean;
  status?: string;
}

export interface SessionInfo {
  sessionId: string;
  cwd: string;
  createdAt: string;
  modelId?: string;
  provider?: string;
  eventCount?: number;
  lastEventType?: string;
  kind?: string;
  title?: string;
}

function binary(): string {
  return AcpClient.resolveBinary(vscode.workspace.getConfiguration('zero').get<string>('path', 'zero'));
}

function envWithLocalBin(): NodeJS.ProcessEnv {
  const extra = vscode.workspace.getConfiguration('zero').get<Record<string, string>>('env', {});
  const env = { ...process.env, ...extra };
  env.PATH = `${path.join(os.homedir(), '.local', 'bin')}${path.delimiter}${env.PATH ?? ''}`;
  const managed = getManagedBinary();
  if (managed) {
    env.PATH = `${path.dirname(managed)}${path.delimiter}${env.PATH}`;
  }
  return env;
}

export function runZero(args: string[], cwd?: string, timeoutMs = 60_000): Promise<{ stdout: string; stderr: string; code: number }> {
  return new Promise((resolve) => {
    execFile(
      binary(),
      args,
      { cwd: cwd ?? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath, env: envWithLocalBin(), timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024 },
      (err, stdout, stderr) => {
        const code = err ? ((err as any).code ?? 1) : 0;
        resolve({ stdout: String(stdout), stderr: String(stderr), code: typeof code === 'number' ? code : 1 });
      },
    );
  });
}

export async function listProviders(): Promise<ProviderInfo[]> {
  const r = await runZero(['providers', 'list', '--json']);
  try {
    const j = JSON.parse(r.stdout);
    return (j.providers ?? []) as ProviderInfo[];
  } catch {
    return [];
  }
}

export async function useProvider(name: string): Promise<string> {
  const r = await runZero(['providers', 'use', name]);
  return r.code === 0 ? r.stdout : r.stderr || r.stdout;
}

export async function addOpenAICompatibleProvider(opts: {
  name: string;
  baseUrl: string;
  model: string;
  /** Plain API key; stored by zero in its local config as an auth header. Use 'no-key' for open servers. */
  apiKey?: string;
  setActive: boolean;
}): Promise<{ ok: boolean; message: string }> {
  const args = ['providers', 'add', 'custom-openai-compatible', '--name', opts.name, '--model', opts.model, '--base-url', opts.baseUrl];
  args.push('--auth-header-value', `Bearer ${opts.apiKey && opts.apiKey.trim() ? opts.apiKey.trim() : 'no-key'}`);
  if (opts.setActive) {
    args.push('--set-active');
  }
  const r = await runZero(args);
  return { ok: r.code === 0, message: (r.stdout + '\n' + r.stderr).trim() };
}

export async function providerModels(name?: string): Promise<string[]> {
  const args = ['providers', 'models'];
  if (name) {
    args.push(name);
  }
  args.push('--json');
  const r = await runZero(args, undefined, 30_000);
  try {
    const j = JSON.parse(r.stdout);
    const models: any[] = j.models ?? j ?? [];
    return models.map((m) => (typeof m === 'string' ? m : m.id ?? m.name)).filter(Boolean);
  } catch {
    return [];
  }
}

export async function listSessions(cwd?: string): Promise<SessionInfo[]> {
  const r = await runZero(['sessions', 'list', '--json']);
  try {
    const arr = JSON.parse(r.stdout) as SessionInfo[];
    const list = Array.isArray(arr) ? arr : [];
    const filtered = cwd ? list.filter((s) => s.cwd === cwd) : list;
    return filtered.sort((a, b) => (b.createdAt ?? '').localeCompare(a.createdAt ?? ''));
  } catch {
    return [];
  }
}

export async function doctor(): Promise<string> {
  const r = await runZero(['doctor'], undefined, 120_000);
  return (r.stdout + '\n' + r.stderr).trim();
}

export async function version(): Promise<string | undefined> {
  const r = await runZero(['--version'], undefined, 10_000);
  return r.code === 0 ? r.stdout.trim() : undefined;
}
