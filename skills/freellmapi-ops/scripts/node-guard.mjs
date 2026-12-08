// Re-exec under a Node inside .nvmrc's major (macOS: ~/.nvm). Homebrew node may exceed `engines`.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
try {
  const want = Number(fs.readFileSync(path.join(repo, '.nvmrc'), 'utf8').trim().replace(/^v/, '').split('.')[0]);
  if (want && Number(process.versions.node.split('.')[0]) !== want && !process.env.FREELLMAPI_NODE_REEXEC) {
    const dir = path.join(os.homedir(), '.nvm', 'versions', 'node');
    const vs = fs.existsSync(dir)
      ? fs.readdirSync(dir).filter((v) => v.startsWith(`v${want}.`)).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
      : [];
    if (vs.length) {
      const bin = path.join(dir, vs[vs.length - 1], 'bin', 'node');
      const r = spawnSync(bin, process.argv.slice(1), {
        stdio: 'inherit',
        env: { ...process.env, FREELLMAPI_NODE_REEXEC: '1', PATH: `${path.dirname(bin)}${path.delimiter}${process.env.PATH}` },
      });
      process.exit(r.status ?? 1);
    }
  }
} catch { /* no .nvmrc or no nvm: run on the current Node */ }
