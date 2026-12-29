/**
 * Cold-start boot benchmarks (fresh Node.js child process).
 * Measures module load latency for `webspresso` root entry and `src/server.js`.
 */

import { bench, describe } from 'vitest';
import { execFileSync } from 'node:child_process';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');

function runColdRequire(relPath) {
  const abs = path.join(ROOT, relPath);
  execFileSync(process.execPath, ['-e', `require(${JSON.stringify(abs)})`], {
    stdio: 'ignore',
  });
}

describe('Cold Start: module load (fresh process)', () => {
  bench('require("webspresso") root barrel', () => {
    runColdRequire('index.js');
  }, { iterations: 5, warmupIterations: 1 });

  bench('require("src/server.js") server module', () => {
    runColdRequire('src/server.js');
  }, { iterations: 5, warmupIterations: 1 });
});
