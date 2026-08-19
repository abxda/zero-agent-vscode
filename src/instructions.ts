import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { Attachment } from './chatView';

/**
 * GitHub Copilot customization files, reused as-is:
 *  - .github/copilot-instructions.md                 (always applied)
 *  - .github/instructions/*.instructions.md          (frontmatter `applyTo: "glob"`; applied when a
 *                                                     relevant file matches, or always when absent)
 *  - .github/prompts/*.prompt.md                     (reusable prompts → slash commands)
 *  - AGENTS.md / ZERO.md are already read by Zero itself.
 */

export interface InstructionFile {
  path: string;
  rel: string;
  applyTo?: string[];
  description?: string;
  body: string;
}

export interface PromptFile {
  name: string; // slash command name
  path: string;
  description?: string;
  body: string;
}

const MAX_TOTAL = 24 * 1024;
const MAX_FILE = 12 * 1024;

function readText(p: string): string | undefined {
  try {
    return fs.readFileSync(p, 'utf8');
  } catch {
    return undefined;
  }
}

/** Parse a minimal YAML frontmatter block (key: value, with quoted/comma/list forms for applyTo). */
export function parseFrontmatter(src: string): { meta: Record<string, string>; body: string } {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(src);
  if (!m) {
    return { meta: {}, body: src };
  }
  const meta: Record<string, string> = {};
  for (const line of m[1].split(/\r?\n/)) {
    const mm = /^([A-Za-z_][\w-]*)\s*:\s*(.*)$/.exec(line);
    if (mm) {
      meta[mm[1]] = mm[2].trim();
    }
  }
  return { meta, body: src.slice(m[0].length) };
}

function parseGlobList(v?: string): string[] | undefined {
  if (!v) {
    return undefined;
  }
  let s = v.trim();
  if (s.startsWith('[') && s.endsWith(']')) {
    s = s.slice(1, -1);
  }
  const parts = s
    .split(',')
    .map((x) => x.trim().replace(/^['"]|['"]$/g, ''))
    .filter(Boolean);
  return parts.length ? parts : undefined;
}

/** Convert a glob (as used by Copilot `applyTo`) to a RegExp over a POSIX relative path. */
export function globToRegExp(glob: string): RegExp {
  let g = glob.trim().replace(/\\/g, '/');
  if (g.startsWith('./')) {
    g = g.slice(2);
  }
  // A bare "*.ts" in Copilot matches files at any depth.
  if (!g.includes('/')) {
    g = '**/' + g;
  }
  let re = '';
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === '*') {
      if (g[i + 1] === '*') {
        // "**/" or "**"
        if (g[i + 2] === '/') {
          re += '(?:.*/)?';
          i += 2;
        } else {
          re += '.*';
          i += 1;
        }
      } else {
        re += '[^/]*';
      }
    } else if (c === '?') {
      re += '[^/]';
    } else if (c === '{') {
      const end = g.indexOf('}', i);
      if (end > i) {
        const alts = g
          .slice(i + 1, end)
          .split(',')
          .map((a) => a.replace(/[.+^$()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*'));
        re += '(?:' + alts.join('|') + ')';
        i = end;
      } else {
        re += '\\{';
      }
    } else if ('.+^$()|[]\\'.includes(c)) {
      re += '\\' + c;
    } else {
      re += c;
    }
  }
  return new RegExp('^' + re + '$');
}

function listDir(dir: string, suffix: string): string[] {
  try {
    return fs
      .readdirSync(dir)
      .filter((f) => f.endsWith(suffix))
      .sort()
      .map((f) => path.join(dir, f));
  } catch {
    return [];
  }
}

export function loadInstructionFiles(root: string): InstructionFile[] {
  const out: InstructionFile[] = [];
  const main = path.join(root, '.github', 'copilot-instructions.md');
  const mainText = readText(main);
  if (mainText && mainText.trim()) {
    out.push({ path: main, rel: '.github/copilot-instructions.md', body: mainText.trim() });
  }
  const dirs = [path.join(root, '.github', 'instructions'), path.join(root, '.github', 'instrutions')]; // tolerate the common typo
  for (const dir of dirs) {
    for (const file of listDir(dir, '.md')) {
      const text = readText(file);
      if (!text || !text.trim()) {
        continue;
      }
      const { meta, body } = parseFrontmatter(text);
      out.push({
        path: file,
        rel: path.relative(root, file).replace(/\\/g, '/'),
        applyTo: parseGlobList(meta['applyTo']),
        description: meta['description'],
        body: body.trim(),
      });
    }
  }
  return out;
}

export function loadPromptFiles(root: string): PromptFile[] {
  const dir = path.join(root, '.github', 'prompts');
  const out: PromptFile[] = [];
  for (const file of listDir(dir, '.prompt.md')) {
    const text = readText(file);
    if (!text) {
      continue;
    }
    const { meta, body } = parseFrontmatter(text);
    out.push({
      name: path.basename(file, '.prompt.md'),
      path: file,
      description: meta['description'],
      body: body.trim(),
    });
  }
  return out;
}

/**
 * Select the instruction files relevant to this message: the global file plus every
 * instructions file whose applyTo matches one of `files` (relative POSIX paths).
 * Returns attachments of kind 'instructions' so the UI can show what was applied.
 */
export function instructionAttachments(root: string, files: string[]): Attachment[] {
  const rels = files.map((f) => (path.isAbsolute(f) ? path.relative(root, f) : f).replace(/\\/g, '/'));
  const result: Attachment[] = [];
  let total = 0;
  for (const inst of loadInstructionFiles(root)) {
    let applies = true;
    if (inst.applyTo && inst.applyTo.length) {
      if (inst.applyTo.some((g) => g === '**' || g === '**/*')) {
        applies = true;
      } else {
        const res = inst.applyTo.map(globToRegExp);
        applies = rels.some((r) => res.some((re) => re.test(r)));
      }
    }
    if (!applies) {
      continue;
    }
    let body = inst.body;
    if (body.length > MAX_FILE) {
      body = body.slice(0, MAX_FILE) + '\n…(truncated)';
    }
    if (total + body.length > MAX_TOTAL) {
      break;
    }
    total += body.length;
    result.push({
      id: `inst:${inst.rel}`,
      kind: 'instructions',
      label: inst.rel,
      path: inst.path,
      text: body,
    });
  }
  return result;
}

/** Expand Copilot prompt-file variables we can resolve locally. */
export function expandPromptVariables(body: string, input?: string): string {
  const ed = vscode.window.activeTextEditor;
  const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? '';
  const file = ed?.document.uri.fsPath ?? '';
  const rel = file ? path.relative(root, file) : '';
  const sel = ed && !ed.selection.isEmpty ? ed.document.getText(ed.selection) : '';
  const vars: Record<string, string> = {
    selection: sel,
    selectedText: sel,
    file: rel,
    fileBasename: path.basename(file),
    fileDirname: path.dirname(rel),
    fileBasenameNoExtension: path.basename(file, path.extname(file)),
    workspaceFolder: root,
    workspaceFolderBasename: path.basename(root),
    input: input ?? '',
  };
  return body.replace(/\$\{(\w+)(?::[^}]*)?\}/g, (m, name: string) => {
    if (name in vars) {
      return vars[name];
    }
    if (name === 'input' || name.startsWith('input')) {
      return input ?? '';
    }
    return m;
  });
}
