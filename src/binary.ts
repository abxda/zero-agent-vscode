import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/**
 * Resolution order for the `zero` binary (compatibility-first):
 *  1. An explicit `zero.path` setting (anything other than the default "zero").
 *  2. The extension-managed binary (exact PINNED version, tested with this release).
 *  3. Well-known install locations / PATH (npm -g, install script, go install).
 */

let managedBinary: string | undefined;

export function setManagedBinary(p: string | undefined): void {
  managedBinary = p && fs.existsSync(p) ? p : undefined;
}

export function getManagedBinary(): string | undefined {
  return managedBinary && fs.existsSync(managedBinary) ? managedBinary : undefined;
}

export function resolveZeroBinary(configured: string): string {
  const explicit = configured && configured !== 'zero';
  if (explicit) {
    return configured;
  }
  const managed = getManagedBinary();
  if (managed) {
    return managed;
  }
  const home = os.homedir();
  const name = process.platform === 'win32' ? 'zero.exe' : 'zero';
  for (const c of [
    path.join(home, '.local', 'bin', name),
    path.join(home, 'go', 'bin', name),
    '/usr/local/bin/' + name,
    '/opt/homebrew/bin/' + name,
  ]) {
    if (fs.existsSync(c)) {
      return c;
    }
  }
  return configured || 'zero'; // let PATH resolution try
}
