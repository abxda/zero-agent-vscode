/* Integration test: runs inside the VS Code extension host (xvfb) and drives the real agent. */
import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import { execFileSync } from 'child_process';

const OUT = process.env.ZERO_TEST_OUT || '/tmp';
function shot(name: string): void {
  try {
    execFileSync('import', ['-window', 'root', path.join(OUT, `${name}.png`)], { timeout: 20000 });
    log(`screenshot ${name}`);
  } catch (e) {
    log(`screenshot failed: ${(e as Error).message}`);
  }
}
function log(s: string): void {
  const line = `[test ${new Date().toISOString()}] ${s}`;
  console.log(line);
  fs.appendFileSync(path.join(OUT, 'test.log'), line + '\n');
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function run(): Promise<void> {
  log('starting');
  // managed binary resolution check (pure, no UI)
  try {
    const binaryMod = require(path.join(__dirname, '..', 'extension.js'));
    void binaryMod;
  } catch { /* bundled; resolution tested via agent spawn below */ }
  const ext = vscode.extensions.getExtension('abxda.zero-agent');
  if (!ext) {
    throw new Error('extension not found');
  }
  const api = (await ext.activate()) as { agent: any; chat: any };
  log('activated');
  await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  await vscode.commands.executeCommand('zero.chatView.focus');
  await sleep(1500);
  // wait ready
  const deadline = Date.now() + 60000;
  while (Date.now() < deadline) {
    const st = api.agent.getState();
    if (st.ready || st.error) {
      log(`state: ${JSON.stringify(st)}`);
      break;
    }
    await sleep(500);
  }
  await sleep(1000);
  shot('01-welcome');
  const st = api.agent.getState();
  if (!st.ready) {
    throw new Error('agent not ready: ' + st.error);
  }
  const events: string[] = [];
  api.agent.on('update', (u: any) => events.push(u.sessionUpdate));
  api.agent.on('permission', (p: any) => {
    log(`permission requested: ${JSON.stringify(p.params.toolCall).slice(0, 200)} options=${p.params.options.map((o: any) => o.optionId)}`);
    // let the webview show it for a moment, then approve from the test
    setTimeout(() => {
      shot('02-permission');
      api.agent.resolvePermission(p.requestId, p.params.options[0].optionId);
    }, 1500);
  });
  const ended = new Promise<string>((res) => api.agent.once('turnEnd', (r: string, e?: string) => res(`${r} ${e ?? ''}`)));
  // open the sample file so the selection gets attached
  const wsRoot = vscode.workspace.workspaceFolders![0].uri.fsPath;
  const doc = await vscode.workspace.openTextDocument(path.join(wsRoot, 'hi.py'));
  const ed = await vscode.window.showTextDocument(doc);
  ed.selection = new vscode.Selection(0, 0, 0, 12);
  await vscode.commands.executeCommand('zero.chatView.focus');
  const prompt = process.env.ZERO_TEST_PROMPT || 'Crea un archivo hola.txt con el texto "hola mundo" usando write_file. Responde muy brevemente.';
  log('sending prompt');
  await api.chat.sendFromCommand(prompt);
  await sleep(4000);
  shot('03-running');
  const result = await Promise.race([ended, sleep(240000).then(() => 'timeout')]);
  log(`turn ended: ${result}`);
  await sleep(1500);
  shot('04-done');
  log(`events: ${events.join(',')}`);
  log(`changed files: ${JSON.stringify(api.agent.changes.changed.map((c: any) => c.path))}`);
  if (result === 'timeout') {
    throw new Error('turn timeout');
  }
  // Diff view for the edited file
  const edited = api.agent.changes.changed.find((c: any) => c.path.endsWith('hi.py'));
  if (edited) {
    await vscode.commands.executeCommand('zero.openDiff', edited.path);
    await sleep(1500);
    shot('05-diff');
    await api.agent.changes.undo(edited.path);
    await sleep(300);
    log(`after undo hi.py = ${JSON.stringify(fs.readFileSync(edited.path, 'utf8'))}`);
  }
  await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  await vscode.commands.executeCommand('zero.chatView.focus');
  await sleep(800);
  shot('06-after-undo');
  // Second turn through a Copilot prompt file (/review) with hi.py open
  const doc2 = await vscode.workspace.openTextDocument(path.join(wsRoot, 'hi.py'));
  await vscode.window.showTextDocument(doc2);
  const ended2 = new Promise<string>((res) => api.agent.once('turnEnd', (r: string) => res(r)));
  await (api.chat as any).onMessage({ type: 'promptFile', name: 'review', input: 'error handling' });
  await sleep(2500);
  shot('07-promptfile');
  log(`turn2 ended: ${await Promise.race([ended2, sleep(120000).then(() => 'timeout')])}`);
  log(`state models: ${JSON.stringify((api.agent.getState().configOptions ?? []).find((o: any) => o.id === 'model'))}`);
}
