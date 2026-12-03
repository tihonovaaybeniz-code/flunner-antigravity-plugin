import { execFileSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildSync } from 'esbuild';

const outfile = join(tmpdir(), `flunner-xplat-${process.pid}.test.mjs`);

buildSync({
  entryPoints: ['src/server/__tests__/crossPlatform.test.ts'],
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node20',
  outfile,
  banner: {
    js: "import { createRequire as __flunnerTestRequire } from 'node:module'; const require = __flunnerTestRequire(import.meta.url);",
  },
});

try {
  execFileSync(process.execPath, ['--test', outfile], { stdio: 'inherit' });
} finally {
  rmSync(outfile, { force: true });
}
