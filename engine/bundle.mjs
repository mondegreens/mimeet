// Shared shipping/test bundle configuration. Importing this file never starts the engine.
import { build } from 'esbuild';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const engineEntries = { main: 'src/main.ts', 'voice-worker': 'src/voice/worker-main.ts', 'voice-journal-worker': 'src/voice/journal-worker.ts' };
export async function bundleEngine(outdir) {
  await build({
    absWorkingDir: import.meta.dirname, entryPoints: engineEntries, outdir: path.resolve(outdir),
    outExtension: { '.js': '.mjs' }, bundle: true, platform: 'node', format: 'esm', target: 'node22',
    external: ['better-sqlite3', 'onnxruntime-node', 'bufferutil', 'utf-8-validate'], logLevel: 'warning',
    banner: { js: "import { createRequire as __mcRequire } from 'node:module'; const require = __mcRequire(import.meta.url);" },
  });
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (!process.argv[2]) throw new Error('bundle_output_directory_required');
  await bundleEngine(process.argv[2]);
}
