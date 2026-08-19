/* Zero Agent — chat webview (Copilot-style UI over the ACP event stream). */
import { marked, Renderer, Tokens } from 'marked';

declare function acquireVsCodeApi(): { postMessage(msg: unknown): void; getState(): any; setState(s: any): void };
const vscode = acquireVsCodeApi();

// ---------- helpers ----------
const $ = <T extends HTMLElement = HTMLElement>(sel: string, root: ParentNode = document): T => root.querySelector(sel) as T;
function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) {
    e.className = cls;
  }
  if (text !== undefined) {
    e.textContent = text;
  }
  return e;
}
function icon(name: string, cls = ''): HTMLElement {
  const i = el('i', `codicon codicon-${name} ${cls}`);
  return i;
}
function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
function post(msg: unknown): void {
  vscode.postMessage(msg);
}
function basename(p: string): string {
  return p.split(/[\\/]/).pop() ?? p;
}

// ---------- markdown ----------
const renderer = new Renderer();
renderer.html = ({ text }: Tokens.HTML | Tokens.Tag) => escapeHtml(text);
renderer.code = ({ text, lang }: Tokens.Code) => {
  const language = (lang ?? '').trim().split(/\s+/)[0];
  return `<div class="codeblock"><div class="codeblock-head"><span class="lang">${escapeHtml(language || 'text')}</span><span class="codeblock-actions"><button class="cb-btn" data-act="copy" title="Copy"><i class="codicon codicon-copy"></i></button><button class="cb-btn" data-act="insert" title="Insert at cursor"><i class="codicon codicon-insert"></i></button><button class="cb-btn" data-act="apply" title="Apply to editor"><i class="codicon codicon-sparkle"></i></button></span></div><pre><code class="language-${escapeHtml(language)}">${escapeHtml(text)}</code></pre></div>`;
};
renderer.link = ({ href, title, text }: Tokens.Link) => {
  const safe = /^(https?:|mailto:|vscode:|command:)/i.test(href) ? href : '#';
  return `<a href="${escapeHtml(safe)}" title="${escapeHtml(title ?? '')}" target="_blank" rel="noreferrer">${text}</a>`;
};
marked.setOptions({ renderer, gfm: true, breaks: false });
function md(src: string): string {
  try {
    return marked.parse(src, { async: false }) as string;
  } catch {
    return `<pre>${escapeHtml(src)}</pre>`;
  }
}

// ---------- state ----------
interface AgentState {
  ready: boolean;
  running: boolean;
  sessionId?: string;
  cwd?: string;
  agentVersion?: string;
  modes?: { currentModeId: string; availableModes: { id: string; name: string; description?: string }[] };
  configOptions?: { id: string; name: string; currentValue: string; options: { value: string; name: string }[] }[];
  model?: string;
  error?: string;
}
let state: AgentState = { ready: false, running: false };
let workspaceRoot = '';
let showThinking = true;
let attachments: any[] = [];

// ---------- DOM skeleton ----------
const app = $('#app');
app.innerHTML = `
<div class="chat">
  <div class="messages" id="messages"></div>
  <div class="bottom">
    <div class="changes" id="changes" hidden></div>
    <div class="status-line" id="statusLine" hidden></div>
    <div class="inputbox" id="inputbox">
      <div class="attachments" id="attachments"></div>
      <textarea id="input" rows="1" placeholder="Ask Zero… (Enter to send, Shift+Enter for newline, / for commands)"></textarea>
      <div class="toolbar">
        <div class="left">
          <button class="tb-btn" id="attachBtn" title="Attach context"><i class="codicon codicon-attach"></i></button>
          <div class="attach-menu" id="attachMenu" hidden>
            <button data-kind="file"><i class="codicon codicon-file"></i> Current file</button>
            <button data-kind="selection"><i class="codicon codicon-selection"></i> Selection</button>
            <button data-kind="pick"><i class="codicon codicon-folder-opened"></i> Pick files…</button>
          </div>
          <select id="modeSelect" class="tb-select" title="Permission mode"></select>
          <button class="tb-btn model-btn" id="modelBtn" title="Change model"><i class="codicon codicon-server-process"></i><span id="modelName">…</span></button>
          <select id="modelSelect" class="tb-select model-select" title="Model" hidden></select>
        </div>
        <div class="right">
          <button class="tb-btn send" id="sendBtn" title="Send (Enter)"><i class="codicon codicon-send"></i></button>
          <button class="tb-btn stop" id="stopBtn" title="Stop (Esc)" hidden><i class="codicon codicon-debug-stop"></i></button>
        </div>
      </div>
      <div class="slash-menu" id="slashMenu" hidden></div>
    </div>
  </div>
</div>`;

const messages = $('#messages');
const input = $<HTMLTextAreaElement>('#input');
const sendBtn = $<HTMLButtonElement>('#sendBtn');
const stopBtn = $<HTMLButtonElement>('#stopBtn');
const statusLine = $('#statusLine');
const modeSelect = $<HTMLSelectElement>('#modeSelect');
const modelSelect = $<HTMLSelectElement>('#modelSelect');
const modelName = $('#modelName');
const attachmentsEl = $('#attachments');
const changesEl = $('#changes');
const slashMenu = $('#slashMenu');
const attachMenu = $('#attachMenu');

// ---------- welcome ----------
function renderWelcome(): void {
  if (messages.children.length) {
    return;
  }
  const w = el('div', 'welcome');
  w.innerHTML = `
    <div class="welcome-logo"><i class="codicon codicon-hubot"></i></div>
    <h2>Zero Agent</h2>
    <p>An AI coding agent that runs on <b>your</b> model — vLLM, Ollama or any OpenAI-compatible endpoint — powered by the <a href="https://github.com/gitlawb/zero">Zero</a> harness.</p>
    <div class="welcome-tips">
      <div><i class="codicon codicon-edit"></i><span>Ask it to explain, fix or refactor code. It reads files, edits them and runs commands — every side effect asks for permission.</span></div>
      <div><i class="codicon codicon-attach"></i><span>Attach the current file or selection as context. The active selection is attached automatically.</span></div>
      <div><i class="codicon codicon-diff"></i><span>Every edit shows up under <b>Changed files</b> with diff / keep / undo.</span></div>
    </div>
    <div class="welcome-actions">
      <button data-prompt="Explain the structure of this repository and the main entry points.">Explain this repo</button>
      <button data-prompt="Find the most likely bug in the currently attached selection and fix it.">Fix my selection</button>
      <button data-prompt="Write unit tests for the attached code following the project's conventions.">Write tests</button>
    </div>
    <div class="welcome-status" id="welcomeStatus"></div>`;
  messages.appendChild(w);
  w.querySelectorAll<HTMLButtonElement>('.welcome-actions button').forEach((b) =>
    b.addEventListener('click', () => {
      input.value = b.dataset.prompt ?? '';
      send();
    }),
  );
  updateWelcomeStatus();
}
function updateWelcomeStatus(): void {
  const ws = document.getElementById('welcomeStatus');
  if (!ws) {
    return;
  }
  if (state.error) {
    ws.innerHTML = `<div class="err"><i class="codicon codicon-warning"></i> ${escapeHtml(state.error)}</div>
      <div class="welcome-fix"><button id="wsRestart">Restart agent</button><button id="wsProvider">Configure provider</button><button id="wsOutput">Show log</button></div>`;
    $('#wsRestart', ws).addEventListener('click', () => post({ type: 'restart' }));
    $('#wsProvider', ws).addEventListener('click', () => post({ type: 'configureProvider' }));
    $('#wsOutput', ws).addEventListener('click', () => post({ type: 'showOutput' }));
  } else if (!state.ready) {
    ws.innerHTML = `<div class="muted"><i class="codicon codicon-loading codicon-modifier-spin"></i> Starting Zero…</div>`;
  } else {
    ws.innerHTML = `<div class="muted"><i class="codicon codicon-check"></i> Connected · zero ${escapeHtml(state.agentVersion ?? '')} · ${escapeHtml(state.model ?? '')}</div>`;
  }
}
function removeWelcome(): void {
  messages.querySelector('.welcome')?.remove();
}

// ---------- turn rendering ----------
interface Turn {
  root: HTMLElement;
  body: HTMLElement;
  currentText?: { el: HTMLElement; src: string; raf?: number };
  currentThought?: { el: HTMLElement; body: HTMLElement; src: string; raf?: number };
  tools: Map<string, ToolCard>;
  plan?: HTMLElement;
}
interface ToolCard {
  root: HTMLElement;
  status: HTMLElement;
  details: HTMLElement;
  output?: HTMLElement;
  locations?: HTMLElement;
  kind: string;
  title: string;
}
let turn: Turn | undefined;
const toolKindIcon: Record<string, string> = {
  read: 'file',
  edit: 'edit',
  delete: 'trash',
  move: 'arrow-right',
  search: 'search',
  execute: 'terminal',
  think: 'checklist',
  fetch: 'globe',
  other: 'tools',
};

function newTurn(): Turn {
  const root = el('div', 'msg assistant');
  const avatar = el('div', 'avatar');
  avatar.appendChild(icon('hubot'));
  const body = el('div', 'body');
  root.appendChild(avatar);
  root.appendChild(body);
  messages.appendChild(root);
  turn = { root, body, tools: new Map() };
  scrollToBottom();
  return turn;
}
function ensureTurn(): Turn {
  return turn ?? newTurn();
}

function appendUserMessage(text: string, atts: any[]): void {
  removeWelcome();
  const root = el('div', 'msg user');
  const avatar = el('div', 'avatar');
  avatar.appendChild(icon('account'));
  const body = el('div', 'body');
  if (atts?.length) {
    const chips = el('div', 'chips');
    for (const a of atts) {
      const c = el('span', `chip ${a.kind}`);
      c.appendChild(icon(a.kind === 'file' ? 'file' : a.kind === 'instructions' ? 'book' : 'selection'));
      c.appendChild(document.createTextNode(a.label));
      c.title = a.kind === 'selection' || a.kind === 'instructions' ? (a.text ?? '').slice(0, 500) : a.path ?? '';
      if (a.path) {
        c.classList.add('link');
        c.addEventListener('click', () => post({ type: 'openFile', path: a.path, line: a.startLine }));
      }
      chips.appendChild(c);
    }
    body.appendChild(chips);
  }
  const t = el('div', 'user-text');
  t.textContent = text;
  body.appendChild(t);
  root.appendChild(avatar);
  root.appendChild(body);
  messages.appendChild(root);
  turn = undefined;
  scrollToBottom();
}

function scheduleRender(fn: () => void, holder: { raf?: number }): void {
  if (holder.raf) {
    return;
  }
  holder.raf = requestAnimationFrame(() => {
    holder.raf = undefined;
    fn();
    scrollToBottom();
  });
}

function onTextChunk(delta: string): void {
  const t = ensureTurn();
  t.currentThought = undefined;
  if (!t.currentText) {
    const e = el('div', 'md');
    t.body.appendChild(e);
    t.currentText = { el: e, src: '' };
  }
  const ct = t.currentText;
  ct.src += delta;
  scheduleRender(() => {
    ct.el.innerHTML = md(ct.src);
  }, ct);
}

function onThoughtChunk(delta: string): void {
  const t = ensureTurn();
  t.currentText = undefined;
  if (!t.currentThought) {
    const wrap = el('details', 'thought');
    wrap.open = true;
    if (!showThinking) {
      wrap.classList.add('hidden');
    }
    const sum = el('summary');
    sum.appendChild(icon('lightbulb'));
    sum.appendChild(el('span', 'label', 'Thinking'));
    const body = el('div', 'thought-body');
    wrap.appendChild(sum);
    wrap.appendChild(body);
    t.body.appendChild(wrap);
    t.currentThought = { el: wrap, body, src: '' };
  }
  const th = t.currentThought;
  th.src += delta;
  scheduleRender(() => {
    th.body.textContent = th.src;
  }, th);
}

function toolCardFor(t: Turn, id: string, u: any): ToolCard {
  let card = t.tools.get(id);
  if (card) {
    return card;
  }
  t.currentText = undefined;
  t.currentThought = undefined;
  const kind = u.kind ?? 'other';
  const root = el('div', `tool kind-${kind}`);
  const head = el('div', 'tool-head');
  head.appendChild(icon(toolKindIcon[kind] ?? 'tools', 'tool-icon'));
  const title = el('span', 'tool-title', prettyTitle(u));
  head.appendChild(title);
  const status = el('span', 'tool-status');
  head.appendChild(status);
  const chevron = icon('chevron-right', 'chevron');
  head.appendChild(chevron);
  const details = el('div', 'tool-details');
  details.hidden = true;
  head.addEventListener('click', () => {
    details.hidden = !details.hidden;
    chevron.className = `codicon codicon-chevron-${details.hidden ? 'right' : 'down'} chevron`;
  });
  root.appendChild(head);
  root.appendChild(details);
  if (u.rawInput) {
    details.appendChild(renderRawInput(kind, u.rawInput));
  }
  t.body.appendChild(root);
  card = { root, status, details, kind, title: u.title ?? '' };
  t.tools.set(id, card);
  return card;
}

function prettyTitle(u: any): string {
  const title: string = u.title ?? 'tool';
  const raw = u.rawInput ?? {};
  const name = title.split(' ')[0];
  const arg = (k: string) => (typeof raw[k] === 'string' ? raw[k] : undefined);
  switch (name) {
    case 'read_file':
      return `Read ${arg('path') ?? ''}`.trim();
    case 'write_file':
      return `Write ${arg('path') ?? ''}`.trim();
    case 'edit_file':
      return `Edit ${arg('path') ?? ''}`.trim();
    case 'apply_patch':
      return 'Apply patch';
    case 'list_directory':
      return `List ${arg('path') ?? '.'}`;
    case 'glob':
      return `Find files ${arg('pattern') ?? ''}`.trim();
    case 'grep':
      return `Search "${arg('pattern') ?? arg('query') ?? ''}"`;
    case 'bash':
    case 'exec_command':
      return `Run ${arg('command') ?? arg('cmd') ?? ''}`.trim();
    case 'write_stdin':
      return 'Write to terminal';
    case 'web_fetch':
      return `Fetch ${arg('url') ?? ''}`.trim();
    case 'web_search':
      return `Web search "${arg('query') ?? ''}"`;
    case 'update_plan':
      return 'Update plan';
    default:
      return title;
  }
}

function renderRawInput(kind: string, raw: any): HTMLElement {
  const wrap = el('div', 'raw');
  if (kind === 'execute' && typeof (raw.command ?? raw.cmd ?? raw.chars) === 'string') {
    const pre = el('pre', 'cmd');
    pre.textContent = '$ ' + (raw.command ?? raw.cmd ?? raw.chars);
    wrap.appendChild(pre);
    return wrap;
  }
  if (typeof raw.content === 'string' && typeof raw.path === 'string') {
    const pre = el('pre', 'content');
    pre.textContent = raw.content.length > 6000 ? raw.content.slice(0, 6000) + '\n…' : raw.content;
    wrap.appendChild(pre);
    return wrap;
  }
  if (typeof raw.patch === 'string') {
    wrap.appendChild(renderDiffText(raw.patch));
    return wrap;
  }
  if (typeof raw.old_string === 'string' && typeof raw.new_string === 'string') {
    const d = el('div', 'minidiff');
    for (const line of raw.old_string.split('\n')) {
      d.appendChild(el('div', 'del', '- ' + line));
    }
    for (const line of raw.new_string.split('\n')) {
      d.appendChild(el('div', 'add', '+ ' + line));
    }
    wrap.appendChild(d);
    return wrap;
  }
  const pre = el('pre', 'json');
  const s = JSON.stringify(raw, null, 2);
  pre.textContent = s.length > 4000 ? s.slice(0, 4000) + '\n…' : s;
  wrap.appendChild(pre);
  return wrap;
}

function renderDiffText(text: string): HTMLElement {
  const d = el('div', 'minidiff');
  for (const line of text.split('\n')) {
    const cls = line.startsWith('+') ? 'add' : line.startsWith('-') ? 'del' : line.startsWith('@@') || line.startsWith('***') ? 'hunk' : '';
    d.appendChild(el('div', cls, line));
  }
  return d;
}

function onToolUpdate(u: any): void {
  const t = ensureTurn();
  const card = toolCardFor(t, u.toolCallId, u);
  if (u.title && u.sessionUpdate === 'tool_call') {
    $('.tool-title', card.root).textContent = prettyTitle(u);
  }
  const status = u.status ?? 'in_progress';
  card.root.dataset.status = status;
  card.status.innerHTML = '';
  if (status === 'in_progress' || status === 'pending') {
    card.status.appendChild(icon('loading', 'codicon-modifier-spin'));
  } else if (status === 'completed') {
    card.status.appendChild(icon('check', 'ok'));
  } else if (status === 'failed') {
    card.status.appendChild(icon('error', 'fail'));
  }
  if (u.content?.length) {
    if (!card.output) {
      card.output = el('div', 'tool-output');
      card.details.appendChild(card.output);
    }
    card.output.innerHTML = '';
    for (const c of u.content) {
      if (c.type === 'content' && c.content?.type === 'text') {
        const text: string = c.content.text ?? '';
        const pre = el('pre', 'out');
        const limit = 3000;
        if (text.length > limit) {
          pre.textContent = text.slice(0, limit);
          const more = el('button', 'more', `Show ${text.length - limit} more chars`);
          more.addEventListener('click', () => {
            pre.textContent = text;
            more.remove();
          });
          card.output.appendChild(pre);
          card.output.appendChild(more);
        } else {
          pre.textContent = text;
          card.output.appendChild(pre);
        }
      } else if (c.type === 'diff') {
        const d = el('div', 'minidiff');
        d.appendChild(el('div', 'hunk', c.path ?? ''));
        for (const line of (c.oldText ?? '').split('\n')) {
          d.appendChild(el('div', 'del', '- ' + line));
        }
        for (const line of (c.newText ?? '').split('\n')) {
          d.appendChild(el('div', 'add', '+ ' + line));
        }
        card.output.appendChild(d);
      } else if (c.type === 'content' && c.content?.type === 'image') {
        const img = el('img', 'tool-img');
        img.src = `data:${c.content.mimeType};base64,${c.content.data}`;
        card.output.appendChild(img);
      }
    }
  }
  if (u.locations?.length) {
    if (!card.locations) {
      card.locations = el('div', 'tool-locations');
      card.root.appendChild(card.locations);
    }
    card.locations.innerHTML = '';
    for (const loc of u.locations) {
      const a = el('span', 'loc');
      a.appendChild(icon('go-to-file'));
      a.appendChild(document.createTextNode(relPath(loc.path) + (loc.line ? `:${loc.line}` : '')));
      a.addEventListener('click', () => post({ type: 'openFile', path: loc.path, line: loc.line }));
      card.locations.appendChild(a);
      if (card.kind === 'edit') {
        const d = el('span', 'loc');
        d.appendChild(icon('diff'));
        d.appendChild(document.createTextNode('diff'));
        d.addEventListener('click', () => post({ type: 'openDiff', path: loc.path }));
        card.locations.appendChild(d);
      }
    }
  }
  // For edit tools without explicit locations, link to the path from rawInput.
  if (card.kind === 'edit' && status === 'completed' && !u.locations?.length && !card.locations) {
    const raw = (card.root as any)._raw ?? {};
    void raw;
  }
  scrollToBottom();
}

function relPath(p: string): string {
  if (workspaceRoot && p.startsWith(workspaceRoot)) {
    return p.slice(workspaceRoot.length).replace(/^[\\/]/, '');
  }
  return p;
}

function onPlan(entries: any[]): void {
  const t = ensureTurn();
  t.currentText = undefined;
  t.currentThought = undefined;
  if (!t.plan) {
    t.plan = el('div', 'plan');
    t.body.appendChild(t.plan);
  }
  t.plan.innerHTML = '';
  const head = el('div', 'plan-head');
  head.appendChild(icon('checklist'));
  head.appendChild(el('span', '', 'Plan'));
  t.plan.appendChild(head);
  for (const e of entries) {
    const row = el('div', `plan-item ${e.status}`);
    row.appendChild(icon(e.status === 'completed' ? 'pass-filled' : e.status === 'in_progress' ? 'loading codicon-modifier-spin' : 'circle-large-outline'));
    row.appendChild(el('span', '', e.content));
    t.plan.appendChild(row);
  }
  scrollToBottom();
}

// ---------- permissions ----------
const pendingPermissionEls = new Map<number, HTMLElement>();
function onPermission(requestId: number, toolCall: any, options: any[]): void {
  const t = ensureTurn();
  const card = toolCardFor(t, toolCall.toolCallId, toolCall);
  card.details.hidden = false;
  $('.chevron', card.root).className = 'codicon codicon-chevron-down chevron';
  const box = el('div', 'perm');
  const q = el('div', 'perm-q');
  q.appendChild(icon('shield'));
  q.appendChild(el('span', '', `Zero wants to ${describeAction(toolCall)}. Allow?`));
  box.appendChild(q);
  const btns = el('div', 'perm-btns');
  for (const o of options) {
    const b = el('button', `perm-btn ${o.kind}`, o.name);
    b.addEventListener('click', () => {
      post({ type: 'permission', requestId, optionId: o.optionId });
      resolvePermissionEl(requestId, o.name);
    });
    btns.appendChild(b);
  }
  const cancel = el('button', 'perm-btn cancel', 'Cancel turn');
  cancel.addEventListener('click', () => {
    post({ type: 'permission', requestId, optionId: null });
    resolvePermissionEl(requestId, 'Cancelled');
  });
  btns.appendChild(cancel);
  box.appendChild(btns);
  card.root.appendChild(box);
  pendingPermissionEls.set(requestId, box);
  setStatus('Waiting for your permission…', 'shield');
  scrollToBottom();
}
function describeAction(tc: any): string {
  const kind = tc.kind ?? 'other';
  const raw = tc.rawInput ?? {};
  switch (kind) {
    case 'execute':
      return 'run a command';
    case 'edit':
      return `edit ${relPath(raw.path ?? '') || 'a file'}`;
    case 'delete':
      return 'delete a file';
    case 'fetch':
      return 'access the network';
    default:
      return `use ${tc.title ?? 'a tool'}`;
  }
}
function resolvePermissionEl(requestId: number, label: string): void {
  const box = pendingPermissionEls.get(requestId);
  if (!box) {
    return;
  }
  pendingPermissionEls.delete(requestId);
  box.innerHTML = '';
  const r = el('div', 'perm-resolved');
  r.appendChild(icon(/reject|cancel/i.test(label) ? 'circle-slash' : 'check'));
  r.appendChild(el('span', '', label));
  box.appendChild(r);
  if (state.running) {
    setStatus('Working…', 'loading');
  }
}

// ---------- status / turn lifecycle ----------
function setStatus(text: string | undefined, ic?: string): void {
  if (!text) {
    statusLine.hidden = true;
    statusLine.innerHTML = '';
    return;
  }
  statusLine.hidden = false;
  statusLine.innerHTML = '';
  statusLine.appendChild(icon(ic ?? 'loading', ic === 'loading' || !ic ? 'codicon-modifier-spin' : ''));
  statusLine.appendChild(el('span', '', text));
}
function onTurnStart(): void {
  setRunning(true);
  setStatus('Working…', 'loading');
}
function onTurnEnd(stopReason: string, error?: string): void {
  setRunning(false);
  setStatus(undefined);
  for (const [id] of pendingPermissionEls) {
    resolvePermissionEl(id, 'Cancelled');
  }
  const t = turn;
  if (error) {
    const e = el('div', 'notice error');
    e.appendChild(icon('error'));
    e.appendChild(el('span', '', error));
    const retry = el('button', 'link-btn', 'Show log');
    retry.addEventListener('click', () => post({ type: 'showOutput' }));
    e.appendChild(retry);
    (t?.body ?? messages).appendChild(e);
  } else if (stopReason === 'cancelled') {
    const e = el('div', 'notice');
    e.appendChild(icon('debug-stop'));
    e.appendChild(el('span', '', 'Stopped.'));
    (t?.body ?? messages).appendChild(e);
  } else if (stopReason === 'max_tokens') {
    const e = el('div', 'notice warn');
    e.appendChild(icon('warning'));
    e.appendChild(el('span', '', 'The model hit its output limit. Ask it to continue.'));
    (t?.body ?? messages).appendChild(e);
  }
  if (t) {
    // finalize any pending renders
    if (t.currentText) {
      t.currentText.el.innerHTML = md(t.currentText.src);
    }
    // collapse thoughts
    t.body.querySelectorAll<HTMLDetailsElement>('details.thought').forEach((d) => (d.open = false));
  }
  turn = undefined;
  scrollToBottom();
  input.focus();
}
function setRunning(r: boolean): void {
  sendBtn.hidden = r;
  stopBtn.hidden = !r;
  input.classList.toggle('running', r);
}

// ---------- notices ----------
function notice(text: string, level: string = 'info'): void {
  removeWelcome();
  const e = el('div', `notice ${level}`);
  e.appendChild(icon(level === 'error' ? 'error' : level === 'warn' ? 'warning' : 'info'));
  e.appendChild(el('span', '', text));
  messages.appendChild(e);
  scrollToBottom();
}

// ---------- changes panel ----------
function renderChanges(files: { path: string; rel: string; existedBefore: boolean; beforeKnown?: boolean }[]): void {
  if (!files.length) {
    changesEl.hidden = true;
    changesEl.innerHTML = '';
    return;
  }
  changesEl.hidden = false;
  changesEl.innerHTML = '';
  const head = el('div', 'changes-head');
  const left = el('span', 'changes-title');
  left.appendChild(icon('diff'));
  left.appendChild(el('span', '', `Changed files (${files.length})`));
  head.appendChild(left);
  const actions = el('span', 'changes-actions');
  const keepAll = el('button', 'mini', 'Keep all');
  keepAll.addEventListener('click', () => post({ type: 'keep' }));
  const undoAll = el('button', 'mini danger', 'Undo all');
  undoAll.addEventListener('click', () => post({ type: 'undo' }));
  actions.appendChild(keepAll);
  actions.appendChild(undoAll);
  head.appendChild(actions);
  changesEl.appendChild(head);
  const list = el('div', 'changes-list');
  for (const f of files) {
    const row = el('div', 'change-row');
    const name = el('span', 'change-name');
    name.appendChild(icon(f.beforeKnown === false ? 'terminal' : f.existedBefore ? 'edit' : 'new-file'));
    name.appendChild(el('span', 'fname', basename(f.rel)));
    name.appendChild(el('span', 'fdir', f.rel.includes('/') ? f.rel.slice(0, f.rel.lastIndexOf('/')) : ''));
    name.title = f.beforeKnown === false ? `${f.path} (changed via shell — previous content unknown)` : f.path;
    name.addEventListener('click', () => post({ type: 'openDiff', path: f.path }));
    row.appendChild(name);
    const acts = el('span', 'change-actions');
    const diff = el('button', 'icon-btn', '');
    diff.title = 'Open diff';
    diff.appendChild(icon('diff'));
    diff.addEventListener('click', () => post({ type: 'openDiff', path: f.path }));
    const keep = el('button', 'icon-btn', '');
    keep.title = 'Keep';
    keep.appendChild(icon('check'));
    keep.addEventListener('click', () => post({ type: 'keep', path: f.path }));
    const undo = el('button', 'icon-btn', '');
    undo.title = 'Undo';
    undo.appendChild(icon('discard'));
    undo.addEventListener('click', () => post({ type: 'undo', path: f.path }));
    acts.appendChild(diff);
    acts.appendChild(keep);
    acts.appendChild(undo);
    row.appendChild(acts);
    list.appendChild(row);
  }
  changesEl.appendChild(list);
}

// ---------- attachments ----------
function renderAttachments(): void {
  attachmentsEl.innerHTML = '';
  if (!attachments.length) {
    attachmentsEl.hidden = true;
    return;
  }
  attachmentsEl.hidden = false;
  for (const a of attachments) {
    const c = el('span', 'chip');
    c.appendChild(icon(a.kind === 'file' ? 'file' : 'selection'));
    c.appendChild(el('span', '', a.label));
    const x = el('span', 'x');
    x.appendChild(icon('close'));
    x.addEventListener('click', () => post({ type: 'removeAttachment', id: a.id }));
    c.appendChild(x);
    attachmentsEl.appendChild(c);
  }
}

// ---------- state UI ----------
function applyState(s: AgentState): void {
  state = s;
  modelName.textContent = shortModel(s.model);
  $('#modelBtn').title = `Model: ${s.model ?? 'unknown'} — click to change`;
  // Inline model dropdown when the provider serves several models (e.g. a vLLM with multiple models).
  const modelOpt = s.configOptions?.find((o) => o.id === 'model');
  const opts = modelOpt?.options ?? [];
  if (opts.length > 1) {
    modelSelect.hidden = false;
    $('#modelBtn').hidden = true;
    modelSelect.innerHTML = '';
    for (const o of opts) {
      const e = el('option');
      e.value = o.value;
      e.textContent = shortModel(o.name || o.value);
      e.title = o.value;
      if (o.value === (modelOpt?.currentValue ?? s.model)) {
        e.selected = true;
      }
      modelSelect.appendChild(e);
    }
    modelSelect.title = `Model: ${s.model ?? ''} (${opts.length} available)`;
  } else {
    modelSelect.hidden = true;
    $('#modelBtn').hidden = false;
  }
  modeSelect.innerHTML = '';
  if (s.modes?.availableModes?.length) {
    modeSelect.hidden = false;
    for (const m of s.modes.availableModes) {
      const o = el('option');
      o.value = m.id;
      o.textContent = m.name;
      o.title = m.description ?? '';
      if (m.id === s.modes.currentModeId) {
        o.selected = true;
      }
      modeSelect.appendChild(o);
    }
  } else {
    modeSelect.hidden = true;
  }
  setRunning(s.running);
  if (!s.running) {
    setStatus(undefined);
  }
  updateWelcomeStatus();
  input.disabled = false;
}
function shortModel(m?: string): string {
  if (!m) {
    return '…';
  }
  const base = m.split('/').pop() ?? m;
  return base.length > 26 ? base.slice(0, 24) + '…' : base;
}

// ---------- input ----------
const SLASH: { cmd: string; desc: string; run: () => void }[] = [
  { cmd: '/new', desc: 'Start a new chat', run: () => post({ type: 'newChat' }) },
  { cmd: '/history', desc: 'Resume a previous session', run: () => post({ type: 'history' }) },
  { cmd: '/model', desc: 'Change model', run: () => post({ type: 'selectModel' }) },
  { cmd: '/mode', desc: 'Change permission mode', run: () => post({ type: 'selectMode' }) },
  { cmd: '/provider', desc: 'Switch provider (vLLM / Ollama / …)', run: () => post({ type: 'selectProvider' }) },
  { cmd: '/file', desc: 'Attach current file', run: () => post({ type: 'attach', kind: 'file' }) },
  { cmd: '/selection', desc: 'Attach current selection', run: () => post({ type: 'attach', kind: 'selection' }) },
  { cmd: '/undo', desc: 'Undo all changes from the last turn', run: () => post({ type: 'undo' }) },
  { cmd: '/restart', desc: 'Restart the agent process', run: () => post({ type: 'restart' }) },
  { cmd: '/log', desc: 'Show the Zero output log', run: () => post({ type: 'showOutput' }) },
  { cmd: '/settings', desc: 'Open extension settings', run: () => post({ type: 'openSettings' }) },
];
let promptFiles: { name: string; description?: string }[] = [];
function allSlash(): { cmd: string; desc: string; run: () => void; promptFile?: string }[] {
  const pf = promptFiles.map((p) => ({
    cmd: '/' + p.name,
    desc: (p.description ?? 'Prompt file') + '  · .github/prompts',
    promptFile: p.name,
    run: () => {
      /* handled in runSlash */
    },
  }));
  return [...pf, ...SLASH];
}
let slashIndex = 0;
function slashMatches(v: string): { cmd: string; desc: string; run: () => void; promptFile?: string }[] {
  const first = v.split(/\s/)[0];
  return allSlash().filter((s) => s.cmd.startsWith(first));
}
function updateSlashMenu(): void {
  const v = input.value;
  if (!v.startsWith('/') || v.includes('\n') || v.includes(' ')) {
    slashMenu.hidden = true;
    return;
  }
  const items = slashMatches(v);
  if (!items.length) {
    slashMenu.hidden = true;
    return;
  }
  slashMenu.hidden = false;
  slashMenu.innerHTML = '';
  slashIndex = Math.min(slashIndex, items.length - 1);
  items.forEach((s, i) => {
    const row = el('div', `slash-item ${i === slashIndex ? 'active' : ''}`);
    row.appendChild(el('b', '', s.cmd));
    row.appendChild(el('span', '', s.desc));
    row.addEventListener('mousedown', (e) => {
      e.preventDefault();
      runSlash(s);
    });
    slashMenu.appendChild(row);
  });
}
function runSlash(s: { cmd: string; run: () => void; promptFile?: string }): void {
  if (s.promptFile) {
    // Prompt files may take free-text input after the command: "/review focus on errors"
    const rest = input.value.startsWith(s.cmd) ? input.value.slice(s.cmd.length).trim() : '';
    if (!input.value.trim().startsWith(s.cmd) || input.value.trim() === s.cmd || rest) {
      input.value = '';
      slashMenu.hidden = true;
      autoGrow();
      post({ type: 'promptFile', name: s.promptFile, input: rest });
      return;
    }
    input.value = s.cmd + ' ';
    slashMenu.hidden = true;
    autoGrow();
    return;
  }
  input.value = '';
  slashMenu.hidden = true;
  autoGrow();
  s.run();
}
function autoGrow(): void {
  input.style.height = 'auto';
  input.style.height = Math.min(input.scrollHeight, 220) + 'px';
}
function send(): void {
  const text = input.value;
  if (!text.trim()) {
    return;
  }
  const first = text.trim().split(/\s/)[0];
  const exact = allSlash().find((s) => s.cmd === first);
  if (exact && (text.trim() === first || exact.promptFile)) {
    runSlash(exact);
    return;
  }
  post({ type: 'send', text });
  input.value = '';
  autoGrow();
  slashMenu.hidden = true;
}

input.addEventListener('input', () => {
  autoGrow();
  updateSlashMenu();
});
input.addEventListener('keydown', (e) => {
  if (!slashMenu.hidden) {
    const items = slashMatches(input.value);
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      slashIndex = (slashIndex + 1) % items.length;
      updateSlashMenu();
      return;
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      slashIndex = (slashIndex - 1 + items.length) % items.length;
      updateSlashMenu();
      return;
    }
    if (e.key === 'Tab' || (e.key === 'Enter' && items.length)) {
      e.preventDefault();
      runSlash(items[slashIndex]);
      return;
    }
    if (e.key === 'Escape') {
      slashMenu.hidden = true;
      return;
    }
  }
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    if (state.running) {
      return;
    }
    send();
  } else if (e.key === 'Escape' && state.running) {
    post({ type: 'cancel' });
  }
});
sendBtn.addEventListener('click', send);
stopBtn.addEventListener('click', () => post({ type: 'cancel' }));
modeSelect.addEventListener('change', () => post({ type: 'setMode', modeId: modeSelect.value }));
modelSelect.addEventListener('change', () => post({ type: 'setModel', model: modelSelect.value }));
$('#modelBtn').addEventListener('click', () => post({ type: 'selectModel' }));
$('#attachBtn').addEventListener('click', (e) => {
  e.stopPropagation();
  attachMenu.hidden = !attachMenu.hidden;
});
attachMenu.querySelectorAll<HTMLButtonElement>('button').forEach((b) =>
  b.addEventListener('click', () => {
    attachMenu.hidden = true;
    post({ type: 'attach', kind: b.dataset.kind });
  }),
);
document.addEventListener('click', () => (attachMenu.hidden = true));

// Code block actions (delegated)
messages.addEventListener('click', (e) => {
  const target = e.target as HTMLElement;
  const btn = target.closest<HTMLButtonElement>('.cb-btn');
  if (!btn) {
    return;
  }
  const block = btn.closest('.codeblock');
  const code = block?.querySelector('code')?.textContent ?? '';
  const lang = block?.querySelector('.lang')?.textContent ?? '';
  const act = btn.dataset.act;
  if (act === 'copy') {
    post({ type: 'copy', text: code });
    flash(btn, 'check');
  } else if (act === 'insert') {
    post({ type: 'insertAtCursor', text: code });
    flash(btn, 'check');
  } else if (act === 'apply') {
    post({ type: 'applyToFile', text: code, lang });
    flash(btn, 'check');
  }
});
function flash(btn: HTMLElement, ic: string): void {
  const i = btn.querySelector('i');
  if (!i) {
    return;
  }
  const old = i.className;
  i.className = `codicon codicon-${ic}`;
  setTimeout(() => (i.className = old), 1200);
}

let stickToBottom = true;
messages.addEventListener('scroll', () => {
  stickToBottom = messages.scrollTop + messages.clientHeight >= messages.scrollHeight - 40;
});
function scrollToBottom(): void {
  if (stickToBottom) {
    messages.scrollTop = messages.scrollHeight;
  }
}

// ---------- messages from extension ----------
window.addEventListener('message', (ev) => {
  const m = ev.data;
  switch (m.type) {
    case 'config':
      showThinking = !!m.showThinking;
      document.body.classList.toggle('hide-thinking', !showThinking);
      break;
    case 'state':
      workspaceRoot = m.workspaceRoot ?? workspaceRoot;
      applyState(m.state);
      break;
    case 'userMessage':
      appendUserMessage(m.text, m.attachments);
      break;
    case 'update': {
      const u = m.update;
      switch (u.sessionUpdate) {
        case 'agent_message_chunk':
          if (u.content?.type === 'text') {
            onTextChunk(u.content.text ?? '');
          }
          break;
        case 'agent_thought_chunk':
          if (u.content?.type === 'text') {
            onThoughtChunk(u.content.text ?? '');
          }
          break;
        case 'tool_call':
        case 'tool_call_update':
          onToolUpdate(u);
          break;
        case 'plan':
          onPlan(u.entries ?? []);
          break;
        default:
          break;
      }
      break;
    }
    case 'permission':
      onPermission(m.requestId, m.toolCall, m.options);
      break;
    case 'permissionResolved':
      resolvePermissionEl(m.requestId, 'Resolved');
      break;
    case 'turnStart':
      onTurnStart();
      break;
    case 'turnEnd':
      onTurnEnd(m.stopReason, m.error);
      break;
    case 'changes':
      renderChanges(m.files ?? []);
      break;
    case 'attachments':
      attachments = m.items ?? [];
      renderAttachments();
      break;
    case 'notice':
      notice(m.text, m.level);
      break;
    case 'clear':
      messages.innerHTML = '';
      turn = undefined;
      pendingPermissionEls.clear();
      renderChanges([]);
      renderWelcome();
      break;
    case 'setInput':
      input.value = m.text ?? '';
      autoGrow();
      input.focus();
      if (m.submit) {
        send();
      }
      break;
    case 'focus':
      input.focus();
      break;
    case 'promptFiles':
      promptFiles = m.items ?? [];
      break;
  }
});

renderWelcome();
renderAttachments();
post({ type: 'ready' });
input.focus();
