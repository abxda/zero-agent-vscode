import * as vscode from 'vscode';
import * as http from 'http';
import * as https from 'https';
import * as cli from './zeroCli';

export interface VllmConfig {
  baseUrl: string;
  apiKey: string;
  profileName: string;
  model: string;
  autoActivate: boolean;
}

export function vllmConfig(): VllmConfig {
  const cfg = vscode.workspace.getConfiguration('zero.vllm');
  return {
    baseUrl: (cfg.get<string>('baseUrl', 'http://10.152.11.81:11704/v1') || '').replace(/\/+$/, ''),
    apiKey: cfg.get<string>('apiKey', ''),
    profileName: cfg.get<string>('profileName', 'vllm') || 'vllm',
    model: cfg.get<string>('model', ''),
    autoActivate: cfg.get<boolean>('autoActivate', true),
  };
}

/** GET {baseUrl}/models and return the served model ids (empty on failure). */
export function fetchVllmModels(baseUrl: string, apiKey = '', timeoutMs = 6000): Promise<{ ok: boolean; models: string[]; error?: string; maxModelLen?: Record<string, number> }> {
  return new Promise((resolve) => {
    let url: URL;
    try {
      url = new URL(baseUrl.replace(/\/+$/, '') + '/models');
    } catch (e) {
      resolve({ ok: false, models: [], error: `invalid URL: ${baseUrl}` });
      return;
    }
    const lib = url.protocol === 'https:' ? https : http;
    const req = lib.get(
      url,
      { headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {}, timeout: timeoutMs },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (c) => (body += c));
        res.on('end', () => {
          if ((res.statusCode ?? 500) >= 400) {
            resolve({ ok: false, models: [], error: `HTTP ${res.statusCode}` });
            return;
          }
          try {
            const j = JSON.parse(body);
            const data: any[] = Array.isArray(j.data) ? j.data : Array.isArray(j.models) ? j.models : [];
            const models = data.map((m) => (typeof m === 'string' ? m : m.id ?? m.name)).filter(Boolean);
            const maxModelLen: Record<string, number> = {};
            for (const m of data) {
              if (m && typeof m === 'object' && typeof m.max_model_len === 'number') {
                maxModelLen[m.id] = m.max_model_len;
              }
            }
            resolve({ ok: true, models, maxModelLen });
          } catch (e) {
            resolve({ ok: false, models: [], error: 'invalid JSON from /models' });
          }
        });
      },
    );
    req.on('timeout', () => {
      req.destroy(new Error('timeout'));
    });
    req.on('error', (e) => resolve({ ok: false, models: [], error: e.message }));
  });
}

export interface VllmSyncResult {
  reachable: boolean;
  models: string[];
  activeModel?: string;
  changed: boolean;
  activated: boolean;
  error?: string;
}

/**
 * Make sure Zero has a provider profile for the configured vLLM endpoint, with the
 * chosen (or first served) model, and optionally make it the active provider.
 */
export async function syncVllmProvider(log: (s: string) => void, userProviderOverride?: string): Promise<VllmSyncResult> {
  const cfg = vllmConfig();
  if (!cfg.baseUrl) {
    return { reachable: false, models: [], changed: false, activated: false, error: 'zero.vllm.baseUrl is empty' };
  }
  const probe = await fetchVllmModels(cfg.baseUrl, cfg.apiKey);
  if (!probe.ok) {
    log(`vLLM ${cfg.baseUrl} unreachable: ${probe.error}`);
    return { reachable: false, models: [], changed: false, activated: false, error: probe.error };
  }
  const models = probe.models;
  log(`vLLM ${cfg.baseUrl} serves: ${models.join(', ') || '(none)'}`);
  let model = cfg.model && models.includes(cfg.model) ? cfg.model : models[0];
  if (!model) {
    return { reachable: true, models, changed: false, activated: false, error: 'vLLM reports no models' };
  }
  const providers = await cli.listProviders();
  const existing = providers.find((p) => p.name === cfg.profileName);
  let changed = false;
  const wantUrl = cfg.baseUrl;
  if (!existing || existing.baseUrl?.replace(/\/+$/, '') !== wantUrl || existing.model !== model) {
    if (existing) {
      await cli.runZero(['providers', 'remove', cfg.profileName]);
    }
    const res = await cli.addOpenAICompatibleProvider({
      name: cfg.profileName,
      baseUrl: wantUrl,
      model,
      apiKey: cfg.apiKey,
      setActive: !!existing?.active, // keep it active if it already was (remove+add would drop that)
    });
    log(`provider ${cfg.profileName}: ${res.message}`);
    if (!res.ok) {
      return { reachable: true, models, changed: false, activated: false, error: res.message };
    }
    changed = true;
  }
  let activated = false;
  const active = providers.find((p) => p.active);
  const overrideValid = !!userProviderOverride && providers.some((p) => p.name === userProviderOverride);
  if (cfg.autoActivate && !overrideValid && (!active || active.name !== cfg.profileName)) {
    const out = await cli.useProvider(cfg.profileName);
    log(out.trim());
    activated = true;
  }
  return { reachable: true, models, activeModel: model, changed, activated };
}
