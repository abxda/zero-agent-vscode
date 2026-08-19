import * as vscode from 'vscode';
import * as path from 'path';
import { ZeroAgent } from './agent';
import { ChatViewProvider, selectionAttachment } from './chatView';
import { BeforeContentProvider, openDiff } from './changes';
import * as cli from './zeroCli';
import { syncVllmProvider, vllmConfig, fetchVllmModels } from './vllm';
import { installZero, installZeroFromFile, managedBinaryPath, PINNED_ZERO_VERSION } from './installer';
import { setManagedBinary, getManagedBinary } from './binary';

let agent: ZeroAgent;
let chat: ChatViewProvider;
let statusBar: vscode.StatusBarItem;
let vllmModels: string[] = [];
let lastAppliedSession: string | undefined;

async function rememberVllmModel(model: string): Promise<void> {
  try {
    const providers = await cli.listProviders();
    const active = providers.find((p) => p.active);
    if (active && active.name === vllmConfig().profileName) {
      await vscode.workspace.getConfiguration('zero.vllm').update('model', model, vscode.ConfigurationTarget.Global);
    }
  } catch {
    /* ignore */
  }
}

export function activate(context: vscode.ExtensionContext): { agent: ZeroAgent; chat: ChatViewProvider } {
  // Prefer the extension-managed (pinned, tested) zero binary when the user has not set zero.path.
  setManagedBinary(managedBinaryPath(context.globalStorageUri.fsPath));
  agent = new ZeroAgent(context);
  chat = new ChatViewProvider(context, agent);

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(ChatViewProvider.viewType, chat, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
    vscode.workspace.registerTextDocumentContentProvider(BeforeContentProvider.scheme, new BeforeContentProvider(agent.changes)),
    agent.output,
    { dispose: () => agent.dispose() },
  );

  statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 90);
  statusBar.command = 'zero.selectModel';
  context.subscriptions.push(statusBar);
  agent.on('state', updateStatusBar);
  updateStatusBar();

  const reg = (id: string, fn: (...args: any[]) => any) =>
    context.subscriptions.push(vscode.commands.registerCommand(id, fn));

  reg('zero.openChat', () => chat.reveal());
  reg('zero.cancel', () => agent.cancel());
  reg('zero.restart', async () => {
    chat.clear();
    await agent.restart();
  });
  reg('zero.newChat', async () => {
    if (agent.running) {
      const ok = await vscode.window.showWarningMessage('A turn is running. Stop it and start a new chat?', 'Stop & New Chat');
      if (!ok) {
        return;
      }
      agent.cancel();
      await new Promise((r) => setTimeout(r, 300));
    }
    chat.clear();
    try {
      await agent.newSession();
    } catch (e) {
      vscode.window.showErrorMessage(`Zero: ${(e as Error).message}`);
    }
    await chat.reveal();
  });

  reg('zero.history', async () => {
    const root = agent.workspaceRoot;
    const sessions = await cli.listSessions(root);
    if (!sessions.length) {
      vscode.window.showInformationMessage('Zero: no previous sessions for this workspace.');
      return;
    }
    const items = sessions.slice(0, 50).map((s) => ({
      label: `$(history) ${formatDate(s.createdAt)}`,
      description: `${s.modelId ?? ''}${s.kind ? ' · ' + s.kind : ''}`,
      detail: `${s.sessionId} · ${s.eventCount ?? 0} events · last: ${s.lastEventType ?? '-'}`,
      id: s.sessionId,
    }));
    const pick = await vscode.window.showQuickPick(items, { placeHolder: 'Resume a previous Zero session', matchOnDetail: true });
    if (!pick) {
      return;
    }
    chat.clear();
    try {
      await agent.loadSession(pick.id);
      chat.notice(`Resumed session ${pick.id}. Previous turns stay in the agent's memory; new messages continue that conversation.`);
    } catch (e) {
      vscode.window.showErrorMessage(`Zero: could not load session: ${(e as Error).message}`);
    }
    await chat.reveal();
  });

  reg('zero.selectModel', async () => {
    await agent.ensureStarted();
    const st = agent.getState();
    const modelOpt = st.configOptions?.find((o) => o.id === 'model');
    let choices: { label: string; description?: string; value: string }[] = [];
    if (modelOpt && modelOpt.options.length) {
      choices = modelOpt.options.map((o) => ({ label: o.name || o.value, description: o.description ?? (o.value !== o.name ? o.value : undefined), value: o.value }));
    } else {
      const live = await cli.providerModels();
      choices = live.map((m) => ({ label: m, value: m }));
    }
    if (!choices.length) {
      const v = vllmConfig();
      const probe = await fetchVllmModels(v.baseUrl, v.apiKey);
      choices = probe.models.map((m) => ({ label: m, description: 'vLLM', value: m }));
    }
    const custom = { label: '$(edit) Enter model id…', value: '__custom__' };
    const pick = await vscode.window.showQuickPick([...choices, custom], {
      placeHolder: `Current model: ${st.model ?? 'unknown'}`,
      matchOnDescription: true,
    });
    if (!pick) {
      return;
    }
    let model = pick.value;
    if (model === '__custom__') {
      const v = await vscode.window.showInputBox({ prompt: 'Model id as served by the provider', value: st.model ?? '' });
      if (!v) {
        return;
      }
      model = v;
    }
    try {
      await agent.setModel(model);
      chat.notice(`Model set to ${model}`);
      await rememberVllmModel(model);
    } catch (e) {
      vscode.window.showErrorMessage(`Zero: ${(e as Error).message}`);
    }
  });

  reg('zero.refreshVllm', async () => {
    const r = await syncVllmProvider((l) => agent.log(l), context.globalState.get<string>('zero.providerOverride'));
    if (!r.reachable) {
      vscode.window.showWarningMessage(`Zero: vLLM at ${vllmConfig().baseUrl} is not reachable (${r.error ?? 'unknown error'}).`);
      return;
    }
    const msg = `vLLM serves ${r.models.length} model(s): ${r.models.join(', ')}`;
    chat.notice(msg);
    if (r.changed || r.activated) {
      chat.clear();
      await agent.restart();
      chat.notice(`Provider "${vllmConfig().profileName}" ${r.activated ? 'activated' : 'updated'} · model ${r.activeModel}`);
    }
  });

  reg('zero.selectMode', async () => {
    await agent.ensureStarted();
    const st = agent.getState();
    const modes = st.modes?.availableModes ?? [];
    if (!modes.length) {
      vscode.window.showInformationMessage('Zero: the agent did not report permission modes.');
      return;
    }
    const pick = await vscode.window.showQuickPick(
      modes.map((m) => ({
        label: `${m.id === st.modes?.currentModeId ? '$(check) ' : ''}${m.name}`,
        description: m.id,
        detail: m.description,
        id: m.id,
      })),
      { placeHolder: 'Permission mode for this session' },
    );
    if (!pick) {
      return;
    }
    try {
      await agent.setMode(pick.id);
    } catch (e) {
      vscode.window.showErrorMessage(`Zero: ${(e as Error).message}`);
    }
  });

  reg('zero.selectProvider', async () => {
    const providers = await cli.listProviders();
    if (!providers.length) {
      const add = await vscode.window.showInformationMessage('Zero: no providers configured yet.', 'Add OpenAI-compatible provider');
      if (add) {
        await vscode.commands.executeCommand('zero.configureProvider');
      }
      return;
    }
    const pick = await vscode.window.showQuickPick(
      providers.map((p) => ({
        label: `${p.active ? '$(check) ' : ''}${p.name}`,
        description: `${p.providerKind} · ${p.model}`,
        detail: p.baseUrl,
        name: p.name,
      })),
      { placeHolder: 'Active provider (the agent restarts after switching)' },
    );
    if (!pick) {
      return;
    }
    const out = await cli.useProvider(pick.name);
    agent.log(out);
    // Remember an explicit choice so the vLLM auto-sync does not override it on the next start.
    await context.globalState.update('zero.providerOverride', pick.name === vllmConfig().profileName ? undefined : pick.name);
    chat.clear();
    await agent.restart();
    chat.notice(`Provider switched to ${pick.name}.`);
  });

  reg('zero.configureProvider', async () => {
    const name = await vscode.window.showInputBox({ prompt: 'Profile name', value: 'vllm-local', validateInput: (v) => (/^[\w.-]+$/.test(v) ? undefined : 'letters, digits, - _ . only') });
    if (!name) {
      return;
    }
    const baseUrl = await vscode.window.showInputBox({ prompt: 'OpenAI-compatible base URL', value: 'http://10.152.11.81:11704/v1' });
    if (!baseUrl) {
      return;
    }
    const model = await vscode.window.showInputBox({ prompt: 'Model id (as returned by /v1/models)', value: 'Qwen/Qwen3.8-27B-FP8' });
    if (!model) {
      return;
    }
    const apiKey = await vscode.window.showInputBox({
      prompt: 'API key (leave empty for an open server such as an internal vLLM without --api-key)',
      password: true,
      value: '',
    });
    if (apiKey === undefined) {
      return;
    }
    const res = await cli.addOpenAICompatibleProvider({ name, baseUrl, model, apiKey, setActive: true });
    agent.log(res.message);
    if (!res.ok) {
      vscode.window.showErrorMessage(`Zero: ${res.message}`);
      return;
    }
    chat.clear();
    await agent.restart();
    chat.notice(`Provider ${name} configured and active (${model} @ ${baseUrl}).`);
  });

  reg('zero.installZero', async () => {
    const registry = vscode.workspace.getConfiguration('zero').get<string>('downloadRegistry', 'https://registry.npmjs.org');
    try {
      const bin = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: `Zero: downloading zero v${PINNED_ZERO_VERSION}…`, cancellable: false },
        async (progress) => {
          let lastPct = 0;
          return installZero(
            context.globalStorageUri.fsPath,
            (l) => agent.log(l),
            (p) => {
              if (p.phase === 'download' && p.total) {
                const pct = Math.floor(((p.received ?? 0) / p.total) * 100);
                progress.report({ increment: pct - lastPct, message: `${pct}% of ${Math.round(p.total / 1e6)} MB` });
                lastPct = pct;
              } else if (p.phase !== 'download') {
                progress.report({ message: p.phase });
              }
            },
            PINNED_ZERO_VERSION,
            registry,
          );
        },
      );
      setManagedBinary(bin);
      agent.log(`managed zero installed at ${bin}`);
      chat.clear();
      await agent.restart();
      chat.notice(`Zero v${PINNED_ZERO_VERSION} installed (${bin}).`);
    } catch (e) {
      const msg = (e as Error).message;
      const pick = await vscode.window.showErrorMessage(
        `Zero download failed: ${msg}`,
        'Install from file…',
        'Use npm instead',
      );
      if (pick === 'Install from file…') {
        await vscode.commands.executeCommand('zero.installZeroFromFile');
      } else if (pick === 'Use npm instead') {
        const term = vscode.window.createTerminal('Install Zero');
        term.show();
        term.sendText('npm install -g @gitlawb/zero', false);
      }
    }
  });

  reg('zero.installZeroFromFile', async () => {
    const picked = await vscode.window.showOpenDialog({
      canSelectMany: false,
      openLabel: 'Install Zero from this file',
      filters: { 'Zero artifact': ['tgz', 'gz', 'exe', ''], 'All files': ['*'] },
      title: `Pick a zero v${PINNED_ZERO_VERSION} artifact (.tgz / .tar.gz / raw binary)`,
    });
    const file = picked?.[0]?.fsPath;
    if (!file) {
      return;
    }
    try {
      const bin = await installZeroFromFile(context.globalStorageUri.fsPath, file, (l) => agent.log(l));
      setManagedBinary(bin);
      chat.clear();
      await agent.restart();
      chat.notice(`Zero installed from ${file}.`);
    } catch (e) {
      vscode.window.showErrorMessage(`Zero: ${(e as Error).message}`);
    }
  });

  reg('zero.doctor', async () => {
    const out = await cli.doctor();
    agent.output.appendLine(out);
    agent.output.show(true);
  });

  // ---- editor actions (Copilot-style) ----
  reg('zero.explainSelection', () => sendSelectionPrompt('Explain what this code does, step by step, and point out anything surprising or risky.'));
  reg('zero.fixSelection', () =>
    sendSelectionPrompt('Find and fix the bug(s) in this code. Apply the fix directly to the file using your edit tools, then summarize what changed.'),
  );
  reg('zero.testsForSelection', () =>
    sendSelectionPrompt('Write unit tests for this code using the project\'s existing test framework and conventions. Create the test file with your tools and run the tests.'),
  );
  reg('zero.addSelectionToChat', async () => {
    chat.attachSelection();
    await chat.reveal();
  });
  reg('zero.addFileToChat', async (uri?: vscode.Uri) => {
    chat.attachActiveFile(uri);
    await chat.reveal();
  });
  reg('zero.inlineChat', async () => {
    const ed = vscode.window.activeTextEditor;
    const q = await vscode.window.showInputBox({
      prompt: ed && !ed.selection.isEmpty ? 'Ask Zero about the selection (it can edit the file)' : 'Ask Zero about this file',
      placeHolder: 'e.g. make this async, add error handling, rename to camelCase…',
    });
    if (!q) {
      return;
    }
    if (ed && !ed.selection.isEmpty) {
      await chat.sendFromCommand(q, [selectionAttachment(ed, 'inline')]);
    } else if (ed) {
      const rel = vscode.workspace.asRelativePath(ed.document.uri, false);
      await chat.sendFromCommand(q, [{ id: 'inline', kind: 'file', label: rel, path: ed.document.uri.fsPath }]);
    } else {
      await chat.sendFromCommand(q);
    }
  });

  // ---- changes ----
  reg('zero.showChanges', async () => {
    const files = agent.changes.changed;
    if (!files.length) {
      vscode.window.showInformationMessage('Zero: no tracked changes from the last turn.');
      return;
    }
    const root = agent.workspaceRoot ?? '';
    const pick = await vscode.window.showQuickPick(
      files.map((f) => ({ label: `$(diff) ${path.relative(root, f.path)}`, description: f.existedBefore ? 'modified' : 'created', path: f.path })),
      { placeHolder: 'Open diff for a changed file' },
    );
    if (pick) {
      await openDiff(pick.path, agent.changes);
    }
  });
  reg('zero.undoChanges', async () => {
    const n = agent.changes.changed.length;
    if (!n) {
      return;
    }
    const ok = await vscode.window.showWarningMessage(`Undo Zero's changes to ${n} file(s)?`, { modal: true }, 'Undo');
    if (ok) {
      await agent.changes.undoAll();
    }
  });
  reg('zero.openDiff', (p: string) => openDiff(agent.resolvePath(p), agent.changes));

  // Auto-open diffs when configured.
  agent.changes.onDidChange((files) => {
    if (vscode.workspace.getConfiguration('zero').get<boolean>('autoOpenDiff', false) && files.length) {
      void openDiff(files[files.length - 1].path, agent.changes);
    }
  });

  // vLLM auto-discovery: make sure Zero has a provider for the configured endpoint and
  // knows which models it serves. Runs at startup and whenever zero.vllm.* changes.
  const vllmSync = async (restartIfChanged: boolean) => {
    try {
      const r = await syncVllmProvider((l) => agent.log(l), context.globalState.get<string>('zero.providerOverride'));
      vllmModels = r.models;
      if (r.reachable && (r.changed || r.activated) && restartIfChanged) {
        chat.clear();
        await agent.restart();
      }
      if (r.reachable && vllmModels.length > 1) {
        agent.log(`vLLM offers ${vllmModels.length} models — use the model dropdown or "Zero: Select Model".`);
      }
      updateStatusBar();
    } catch (e) {
      agent.log(`vLLM sync failed: ${(e as Error).message}`);
    }
  };
  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('zero.vllm')) {
        void vllmSync(true);
      }
    }),
  );
  // Apply the remembered vLLM model to every new session (Zero keeps model choice per session).
  agent.on('state', () => {
    const st = agent.getState();
    const want = vllmConfig().model;
    if (st.ready && !st.running && want && st.model && st.model !== want && st.configOptions?.some((o) => o.id === 'model' && o.options.some((x) => x.value === want))) {
      if (lastAppliedSession !== st.sessionId) {
        lastAppliedSession = st.sessionId;
        void agent.setModel(want).catch((err) => agent.log(`could not apply remembered model: ${err.message}`));
      }
    }
  });

  // Gate the first agent start on the vLLM sync so the first session already uses the vLLM profile.
  agent.startupGate = (async () => {
    const v = await cli.version();
    if (v) {
      await vllmSync(false);
    }
  })();

  // Warm up: start agent lazily when the view is first shown; but check the binary now.
  void cli.version().then(async (v) => {
    if (!v) {
      const pick = await vscode.window.showInformationMessage(
        `Zero Agent needs the zero agent (a self-contained ~30 MB binary). Download v${PINNED_ZERO_VERSION} now?`,
        `Download zero v${PINNED_ZERO_VERSION}`,
        'Install from file…',
        'Open Settings',
      );
      if (pick?.startsWith('Download')) {
        await vscode.commands.executeCommand('zero.installZero');
      } else if (pick === 'Install from file…') {
        await vscode.commands.executeCommand('zero.installZeroFromFile');
      } else if (pick === 'Open Settings') {
        await vscode.commands.executeCommand('workbench.action.openSettings', 'zero.path');
      }
    } else {
      agent.log(`found ${v}${getManagedBinary() ? ' (managed)' : ''}`);
      if (!v.includes(PINNED_ZERO_VERSION)) {
        agent.log(`note: running ${v}, tested with zero ${PINNED_ZERO_VERSION}. If something misbehaves, run "Zero: Install Pinned Zero" to switch to the tested version.`);
      }
    }
  });
  return { agent, chat };
}

async function sendSelectionPrompt(instruction: string): Promise<void> {
  const ed = vscode.window.activeTextEditor;
  if (!ed || ed.selection.isEmpty) {
    vscode.window.showInformationMessage('Zero: select some code first.');
    return;
  }
  await chat.sendFromCommand(instruction, [selectionAttachment(ed, 'cmd')]);
}

function updateStatusBar(): void {
  const st = agent.getState();
  if (st.error && !st.ready) {
    statusBar.text = '$(warning) Zero';
    statusBar.tooltip = st.error;
    statusBar.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
  } else if (st.running) {
    statusBar.text = `$(loading~spin) Zero · ${shortModel(st.model)}`;
    statusBar.tooltip = 'Zero is working… (click to change model)';
    statusBar.backgroundColor = undefined;
  } else {
    statusBar.text = `$(hubot) Zero · ${shortModel(st.model)}`;
    statusBar.tooltip = `Zero Agent — model: ${st.model ?? '?'}\nmode: ${st.modes?.currentModeId ?? '?'}${vllmModels.length ? `\nvLLM models: ${vllmModels.join(', ')}` : ''}\nClick to change model`;
    statusBar.backgroundColor = undefined;
  }
  statusBar.show();
}

function shortModel(m?: string): string {
  if (!m) {
    return '…';
  }
  const base = m.split('/').pop() ?? m;
  return base.length > 24 ? base.slice(0, 22) + '…' : base;
}

function formatDate(iso?: string): string {
  if (!iso) {
    return '?';
  }
  const d = new Date(iso);
  return isNaN(d.getTime()) ? iso : d.toLocaleString();
}

export function deactivate(): void {
  agent?.dispose();
}
