import * as fs from 'fs';
import * as path from 'path';
import * as https from 'https';
import * as zlib from 'zlib';
import * as crypto from 'crypto';
import { execFile } from 'child_process';

/**
 * Self-contained installer for the Zero binary.
 *
 * Zero is a statically linked Go executable (no runtime dependencies). Its releases are
 * published per platform on the npm registry as `@gitlawb/zero@<version>-<platform>`.
 * We download that tarball over HTTPS, verify the registry's sha512 integrity, and
 * extract ONLY the top-level executables (zero + sandbox helpers) — skipping the large
 * optional `helpers/` tree used for browser/terminal control.
 *
 * Compatibility: PINNED_ZERO_VERSION is the exact version this extension release was
 * tested against. The managed install always uses this version, so extension+agent are
 * a known-good pair; a newer zero on PATH is only used when the managed copy is absent
 * or the user points `zero.path` at it explicitly.
 */

export const PINNED_ZERO_VERSION = '0.7.0';
/** ACP protocol version this extension speaks (zero negotiates at initialize). */
export const SUPPORTED_ACP_VERSION = 1;



export function platformKey(): string | undefined {
  const map: Record<string, string> = {
    'linux-x64': 'linux-x64',
    'linux-arm64': 'linux-arm64',
    'darwin-x64': 'darwin-x64',
    'darwin-arm64': 'darwin-arm64',
    'win32-x64': 'win32-x64',
    // Windows ARM runs the x64 build under emulation (per Zero's docs).
    'win32-arm64': 'win32-x64',
  };
  return map[`${process.platform}-${process.arch}`];
}

export function managedDir(storageDir: string, version = PINNED_ZERO_VERSION): string {
  return path.join(storageDir, 'zero-bin', version);
}

export function managedBinaryPath(storageDir: string, version = PINNED_ZERO_VERSION): string {
  const name = process.platform === 'win32' ? 'zero.exe' : 'zero';
  return path.join(managedDir(storageDir, version), name);
}

interface RegistryDist {
  tarball: string;
  integrity?: string; // "sha512-<base64>"
  size?: number;
}

function fetchJson(url: string, timeoutMs = 15000): Promise<any> {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers: { accept: 'application/json' }, timeout: timeoutMs }, (res) => {
      if ((res.statusCode ?? 500) >= 400) {
        reject(new Error(`HTTP ${res.statusCode} for ${url}`));
        res.resume();
        return;
      }
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => (body += c));
      res.on('end', () => {
        try {
          resolve(JSON.parse(body));
        } catch (e) {
          reject(e);
        }
      });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}

/** Minimal streaming tar extractor: writes only top-level `package/<file>` entries. */
class TarTopLevelExtractor {
  private buf: Buffer = Buffer.alloc(0);
  private pendingFile: { fd: number; remaining: number; pad: number } | undefined;
  written: string[] = [];

  constructor(private destDir: string, private wanted: (name: string) => boolean) {}

  push(chunk: Buffer): void {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    this.drain();
  }

  private drain(): void {
    for (;;) {
      if (this.pendingFile) {
        const take = Math.min(this.pendingFile.remaining, this.buf.length);
        if (take > 0) {
          fs.writeSync(this.pendingFile.fd, this.buf.subarray(0, take));
          this.pendingFile.remaining -= take;
          this.buf = this.buf.subarray(take);
        }
        if (this.pendingFile.remaining > 0) {
          return; // need more data
        }
        // consume padding
        const pad = Math.min(this.pendingFile.pad, this.buf.length);
        this.buf = this.buf.subarray(pad);
        this.pendingFile.pad -= pad;
        if (this.pendingFile.pad > 0) {
          return;
        }
        fs.closeSync(this.pendingFile.fd);
        this.pendingFile = undefined;
        continue;
      }
      if (this.buf.length < 512) {
        return;
      }
      const header = this.buf.subarray(0, 512);
      if (header.every((b) => b === 0)) {
        this.buf = this.buf.subarray(512);
        continue; // end blocks
      }
      let name = header.toString('utf8', 0, 100).replace(/\0.*$/, '');
      const prefix = header.toString('utf8', 345, 500).replace(/\0.*$/, '');
      if (prefix) {
        name = prefix + '/' + name;
      }
      const sizeOctal = header.toString('utf8', 124, 136).replace(/\0.*$/, '').trim();
      const size = parseInt(sizeOctal || '0', 8) || 0;
      const type = String.fromCharCode(header[156]);
      this.buf = this.buf.subarray(512);
      const pad = (512 - (size % 512)) % 512;
      const isFile = type === '0' || type === '\0';
      // npm tarballs prefix entries with "package/"; GitHub release tars may use
      // "./", a versioned dir, or no prefix. Accept a single leading directory.
      let rel = name.replace(/^\.\//, '');
      const parts = rel.split('/').filter(Boolean);
      if (parts.length === 2) {
        rel = parts[1]; // package/zero, zero-v0.7.0-linux-x64/zero, ...
      } else if (parts.length === 1) {
        rel = parts[0];
      } else {
        rel = '';
      }
      const topLevel = isFile && !!rel;
      if (topLevel && this.wanted(rel)) {
        const dest = path.join(this.destDir, rel);
        const fd = fs.openSync(dest, 'w', 0o755);
        this.pendingFile = { fd, remaining: size, pad };
        this.written.push(dest);
        continue;
      }
      // skip content
      const skip = size + pad;
      if (this.buf.length >= skip) {
        this.buf = this.buf.subarray(skip);
        continue;
      }
      // not enough buffered: discard the rest as it streams in
      this.pendingFile = { fd: openNull(), remaining: size, pad };
      continue;
    }
  }
}

function openNull(): number {
  return fs.openSync(process.platform === 'win32' ? '\\\\.\\NUL' : '/dev/null', 'w');
}

export interface InstallProgress {
  phase: 'metadata' | 'download' | 'verify' | 'extract' | 'done';
  received?: number;
  total?: number;
}

/**
 * Download and install the pinned Zero version into `storageDir`.
 * Returns the path to the managed binary. Throws with a readable message on failure.
 */
export async function installZero(
  storageDir: string,
  log: (s: string) => void,
  onProgress?: (p: InstallProgress) => void,
  version = PINNED_ZERO_VERSION,
  registry = 'https://registry.npmjs.org',
): Promise<string> {
  const plat = platformKey();
  if (!plat) {
    throw new Error(`Unsupported platform ${process.platform}-${process.arch}. Install zero manually (npm install -g @gitlawb/zero) and set "zero.path".`);
  }
  onProgress?.({ phase: 'metadata' });
  const meta = await fetchJson(`${registry.replace(/\/+$/, '')}/@gitlawb%2Fzero`);
  const pkgVersion = `${version}-${plat}`;
  const vmeta = meta.versions?.[pkgVersion];
  if (!vmeta?.dist?.tarball) {
    throw new Error(`Zero ${pkgVersion} not found on the npm registry.`);
  }
  const dist: RegistryDist = vmeta.dist;
  log(`downloading ${dist.tarball} (${dist.size ? Math.round(dist.size / 1e6) + ' MB' : 'unknown size'})`);

  const dir = managedDir(storageDir, version);
  const tmp = dir + '.tmp';
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.mkdirSync(tmp, { recursive: true });

  const wantedNames = new Set(
    process.platform === 'win32'
      ? ['zero.exe', 'zero-windows-command-runner.exe', 'zero-windows-sandbox-setup.exe']
      : process.platform === 'linux'
        ? ['zero', 'zero-linux-sandbox', 'zero-seccomp']
        : ['zero'],
  );
  const extractor = new TarTopLevelExtractor(tmp, (n) => wantedNames.has(n));
  const hash = crypto.createHash('sha512');
  const expected = dist.integrity?.startsWith('sha512-') ? dist.integrity.slice('sha512-'.length) : undefined;

  await new Promise<void>((resolve, reject) => {
    const req = https.get(dist.tarball, { timeout: 60_000 }, (res) => {
      if ((res.statusCode ?? 500) >= 400) {
        reject(new Error(`HTTP ${res.statusCode} downloading zero`));
        res.resume();
        return;
      }
      const total = Number(res.headers['content-length'] || dist.size || 0) || undefined;
      let received = 0;
      const gunzip = zlib.createGunzip();
      res.on('data', (c: Buffer) => {
        hash.update(c);
        received += c.length;
        onProgress?.({ phase: 'download', received, total });
      });
      res.on('error', reject);
      gunzip.on('data', (c: Buffer) => {
        try {
          extractor.push(c);
        } catch (e) {
          reject(e as Error);
          res.destroy();
        }
      });
      gunzip.on('error', reject);
      gunzip.on('end', () => resolve());
      res.pipe(gunzip);
    });
    req.on('timeout', () => req.destroy(new Error('download timeout')));
    req.on('error', reject);
  });

  onProgress?.({ phase: 'verify' });
  if (expected) {
    const got = hash.digest('base64');
    if (got !== expected) {
      fs.rmSync(tmp, { recursive: true, force: true });
      throw new Error('integrity check failed for the downloaded zero tarball');
    }
    log('sha512 integrity OK');
  }
  const binName = process.platform === 'win32' ? 'zero.exe' : 'zero';
  const binTmp = path.join(tmp, binName);
  if (!fs.existsSync(binTmp)) {
    fs.rmSync(tmp, { recursive: true, force: true });
    throw new Error(`tarball did not contain ${binName} (extracted: ${extractor.written.map((w) => path.basename(w)).join(', ') || 'nothing'})`);
  }
  if (process.platform !== 'win32') {
    for (const f of extractor.written) {
      fs.chmodSync(f, 0o755);
    }
  }
  onProgress?.({ phase: 'extract' });

  // Sanity check: run --version before promoting.
  const reported = await new Promise<string>((resolve, reject) => {
    execFile(binTmp, ['--version'], { timeout: 20_000 }, (err, stdout) => {
      if (err) {
        reject(new Error(`downloaded binary failed to run: ${err.message}`));
      } else {
        resolve(String(stdout).trim());
      }
    });
  });
  log(`verified: ${reported}`);
  if (!reported.includes(version)) {
    log(`warning: reported version "${reported}" does not mention ${version}`);
  }

  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  fs.renameSync(tmp, dir);
  onProgress?.({ phase: 'done' });
  return path.join(dir, binName);
}


/**
 * Offline install: take a locally provided artifact and place the pinned-version layout
 * in storageDir. Accepts:
 *  - a npm platform tarball (zero-<ver>-<platform>.tgz) or GitHub release .tar.gz
 *  - a raw zero binary (zero / zero.exe)
 * For air-gapped machines: download the artifact elsewhere and point this at it.
 */
export async function installZeroFromFile(
  storageDir: string,
  filePath: string,
  log: (s: string) => void,
  version = PINNED_ZERO_VERSION,
): Promise<string> {
  const dir = managedDir(storageDir, version);
  const tmp = dir + '.tmp';
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.mkdirSync(tmp, { recursive: true });
  const binName = process.platform === 'win32' ? 'zero.exe' : 'zero';
  const lower = filePath.toLowerCase();

  if (lower.endsWith('.tgz') || lower.endsWith('.tar.gz')) {
    const wantedNames = new Set(
      process.platform === 'win32'
        ? ['zero.exe', 'zero-windows-command-runner.exe', 'zero-windows-sandbox-setup.exe']
        : process.platform === 'linux'
          ? ['zero', 'zero-linux-sandbox', 'zero-seccomp']
          : ['zero'],
    );
    // GitHub release tars may not use the "package/" prefix; accept both.
    const extractor = new TarTopLevelExtractor(tmp, (n) => wantedNames.has(n));
    (extractor as any).wantedLoose = wantedNames;
    await new Promise<void>((resolve, reject) => {
      const gunzip = zlib.createGunzip();
      const src = fs.createReadStream(filePath);
      src.on('error', reject);
      gunzip.on('error', reject);
      gunzip.on('data', (c: Buffer) => {
        try {
          extractor.push(c);
        } catch (e) {
          reject(e as Error);
        }
      });
      gunzip.on('end', resolve);
      src.pipe(gunzip);
    });
    if (!fs.existsSync(path.join(tmp, binName))) {
      fs.rmSync(tmp, { recursive: true, force: true });
      throw new Error(`the archive did not contain a top-level ${binName} (found: ${extractor.written.map((w) => path.basename(w)).join(', ') || 'nothing'})`);
    }
  } else {
    // Raw binary
    fs.copyFileSync(filePath, path.join(tmp, binName));
  }
  if (process.platform !== 'win32') {
    for (const f of fs.readdirSync(tmp)) {
      fs.chmodSync(path.join(tmp, f), 0o755);
    }
  }
  const reported = await new Promise<string>((resolve, reject) => {
    execFile(path.join(tmp, binName), ['--version'], { timeout: 20_000 }, (err, stdout) => {
      if (err) {
        reject(new Error(`the provided binary failed to run: ${err.message}`));
      } else {
        resolve(String(stdout).trim());
      }
    });
  });
  log(`verified: ${reported}`);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  fs.renameSync(tmp, dir);
  return path.join(dir, binName);
}
