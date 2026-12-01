// The CommonJS entry, for hosts that `require` (a CommonJS server, its test
// runner). bpmn-moddle and its own dependencies export ES modules only, which
// a CommonJS loader cannot read, so they are bundled in; the language package,
// a CommonJS peer the host already holds, stays outside.
import { build } from 'esbuild';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
await build({
  entryPoints: [join(root, 'src', 'index.ts')],
  outfile: join(root, 'dist', 'cjs', 'index.cjs'),
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node22',
  external: ['@listen-fire/movement-lang'],
  logLevel: 'warning',
});
