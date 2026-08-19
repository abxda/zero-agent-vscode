const esbuild = require('esbuild');
const production = process.argv.includes('--production');
const watch = process.argv.includes('--watch');

async function main() {
  const ext = await esbuild.context({
    entryPoints: ['src/extension.ts'],
    bundle: true,
    format: 'cjs',
    minify: production,
    sourcemap: !production,
    platform: 'node',
    outfile: 'dist/extension.js',
    external: ['vscode'],
    logLevel: 'info',
  });
  const web = await esbuild.context({
    entryPoints: ['media/main.ts'],
    bundle: true,
    format: 'iife',
    minify: production,
    sourcemap: !production,
    platform: 'browser',
    outfile: 'dist/webview.js',
    logLevel: 'info',
  });
  if (watch) {
    await Promise.all([ext.watch(), web.watch()]);
  } else {
    await Promise.all([ext.rebuild(), web.rebuild()]);
    await Promise.all([ext.dispose(), web.dispose()]);
  }
}
main().catch((e) => { console.error(e); process.exit(1); });
