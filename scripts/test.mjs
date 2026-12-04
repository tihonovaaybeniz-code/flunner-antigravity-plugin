import { execFileSync } from 'node:child_process';
import { readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildSync } from 'esbuild';

const testDir = 'src/server/__tests__';
const testFiles = readdirSync(testDir)
  .filter((f) => f.endsWith('.test.ts'))
  .sort();

const outfiles = [];
try {
  for (const file of testFiles) {
    const base = file.replace(/\.test\.ts$/, '');
    const outfile = join(tmpdir(), `flunner-${base}-${process.pid}.test.mjs`);
    outfiles.push(outfile);
    buildSync({
      entryPoints: [join(testDir, file)],
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node20',
      outfile,
      banner: {
        js: "import { createRequire as __flunnerTestRequire } from 'node:module'; const require = __flunnerTestRequire(import.meta.url);",
      },
    });
  }

  execFileSync(process.execPath, ['--test', ...outfiles], { stdio: 'inherit' });
} finally {
  for (const outfile of outfiles) {
    rmSync(outfile, { force: true });
  }
}
