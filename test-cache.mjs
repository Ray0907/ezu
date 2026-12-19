// render cache: key, planted hit, corrupt entry, concurrency, permissions, opt-out, eviction
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, spawn } from 'node:child_process';
import { cacheKey, toPng } from './ezu.js';

let bad = 0;
const check = (name, ok, extra = '') => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} cache: ${name}${ok ? '' : ' ' + extra}`); if (!ok) bad++; };
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ezu-cache-'));
const isPng = b => b.length > 100 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
const A = 'flowchart LR\n  A --> B', B = 'flowchart LR\n  A --> C';
const files = d => fs.existsSync(d) ? fs.readdirSync(d) : [];

// key: every input that changes the picture changes the key
{
  const f1 = 'Arial:1:100', f2 = 'Arial:2:100';
  const k = cacheKey(A, false, f1);
  check('same input, same key', k === cacheKey(A, false, f1));
  check('text changes key', k !== cacheKey(B, false, f1));
  check('theme changes key', k !== cacheKey(A, true, f1));
  check('font identity changes key', k !== cacheKey(A, false, f2));
}

// planted entry is served: proves the second call reads the cache, not the renderer
{
  const dir = tmp(); process.env.EZU_CACHE_DIR = dir; delete process.env.EZU_NO_CACHE;
  const first = toPng(A), other = toPng(B);
  const entry = files(dir).filter(f => f.endsWith('.png'));
  check('first render writes one entry', entry.length === 2 && isPng(first));
  const p = path.join(dir, entry.find(f => fs.readFileSync(path.join(dir, f)).equals(first)));
  fs.writeFileSync(p, other);
  check('planted PNG is served', toPng(A).equals(other));
  // a corrupt entry is not served: it is re-rendered and repaired
  fs.writeFileSync(p, 'not a png');
  const again = toPng(A);
  check('corrupt entry re-rendered', again.equals(first) && fs.readFileSync(p).equals(first));
  const mode = fs.statSync(dir).mode & 0o777;
  check('directory is private', mode === 0o700, mode.toString(8));
  fs.rmSync(dir, { recursive: true });
}

// directory is created private even when it did not exist
{
  const dir = path.join(tmp(), 'sub', 'ezu'); process.env.EZU_CACHE_DIR = dir;
  toPng(A);
  check('new directory is 0700', (fs.statSync(dir).mode & 0o777) === 0o700);
  fs.rmSync(path.dirname(path.dirname(dir)), { recursive: true });
}

// a pre-existing directory that others can write is not trusted: nothing is read from or written to it
{
  const dir = tmp(); fs.chmodSync(dir, 0o755); process.env.EZU_CACHE_DIR = dir;
  const png = toPng(A);
  check('loose directory is not used', isPng(png) && files(dir).length === 0, files(dir).join(','));
  fs.rmSync(dir, { recursive: true });
}

// opt-out writes nothing
{
  const dir = path.join(tmp(), 'off'); process.env.EZU_CACHE_DIR = dir; process.env.EZU_NO_CACHE = '1';
  const png = toPng(A);
  check('EZU_NO_CACHE leaves no directory', isPng(png) && !fs.existsSync(dir));
  delete process.env.EZU_NO_CACHE;
}

// eviction: over the limit, the oldest entries go
{
  const dir = tmp(); process.env.EZU_CACHE_DIR = dir; process.env.EZU_CACHE_MAX = '3';
  const texts = [1, 2, 3, 4, 5].map(i => `flowchart LR\n  A --> N${i}`);
  texts.forEach((t, i) => { toPng(t); const f = files(dir).map(n => path.join(dir, n)).sort((a, b) => fs.statSync(a).mtimeMs - fs.statSync(b).mtimeMs); const t0 = Date.now() / 1000 - 1000 + i * 10; fs.utimesSync(f.at(-1), t0, t0); });
  const left = files(dir);
  check('keeps at most EZU_CACHE_MAX', left.length === 3, String(left.length));
  fs.rmSync(dir, { recursive: true }); delete process.env.EZU_CACHE_MAX;
}

// concurrency: two processes render the same diagram into a fresh dir
{
  const dir = tmp(); const out = [];
  const run = () => new Promise(res => {
    const p = spawn(process.execPath, ['--input-type=module', '-e', `import {toPng} from './ezu.js'; process.stdout.write(toPng(${JSON.stringify(A)}))`],
      { env: { ...process.env, EZU_CACHE_DIR: dir }, cwd: path.dirname(new URL(import.meta.url).pathname) });
    const chunks = []; p.stdout.on('data', c => chunks.push(c)); p.on('close', () => res(Buffer.concat(chunks)));
  });
  const [x, y] = await Promise.all([run(), run()]);
  check('concurrent runs both get a whole PNG', isPng(x) && x.equals(y));
  check('no temp files left', files(dir).every(f => f.endsWith('.png')) && files(dir).length === 1, files(dir).join(','));
  fs.rmSync(dir, { recursive: true });
}

process.exit(bad ? 1 : 0);
