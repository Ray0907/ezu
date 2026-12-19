// kitty bands: tiny or missing windows, narrow images, image ids, exact row math
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { kitty } from './ezu.js';

let bad = 0;
const check = (name, ok, extra = '') => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} bands: ${name}${ok ? '' : ' ' + extra}`); if (!ok) bad++; };
const here = path.dirname(fileURLToPath(import.meta.url));
const fake = (w, h) => { const b = Buffer.alloc(64); b.writeUInt32BE(w, 16); b.writeUInt32BE(h, 20); return b; }; // header-only stand-in
const bands = out => [...out.matchAll(/a=p,i=(\d+),x=0,y=(\d+),w=(\d+),h=(\d+),c=(\d+),r=(\d+)/g)].map(m => m.slice(1).map(Number));

// a window of 3 rows or fewer must not hang or run out of memory; every band is at least one row
for (const maxRows of [0, -2]) {
  const r = spawnSync(process.execPath, ['--max-old-space-size=64', '--input-type=module', '-e',
    `import {kitty} from './ezu.js'; const o = kitty(Buffer.from(${JSON.stringify([...fake(100, 900)])}), 6, {cellW: 18, cellH: 36, maxRows: ${maxRows}, pad: ''}); process.stdout.write(String(o.length))`],
    { cwd: here, timeout: 8000, encoding: 'utf8' });
  check(`maxRows ${maxRows} terminates`, r.status === 0, `status ${r.status} signal ${r.signal}`);
}

// rows are computed with one division: 100x900 px at 6 columns of 18x36 px is exactly 27 rows
{
  const out = kitty(fake(100, 900), 6, { cellW: 18, cellH: 36, maxRows: 1000, pad: '' });
  check('27 rows fit a 1000-row window in one a=T', out.includes('a=T'));
  check('27 rows still fit a 27-row window', kitty(fake(100, 900), 6, { cellW: 18, cellH: 36, maxRows: 27, pad: '' }).includes('a=T'));
  check('27 rows do not fit a 26-row window', bands(kitty(fake(100, 900), 6, { cellW: 18, cellH: 36, maxRows: 26, pad: '' })).length === 2);
  const tall = bands(kitty(fake(100, 900), 6, { cellW: 18, cellH: 36, maxRows: 9, pad: '' }));
  check('27 rows make exactly 3 bands of 9', tall.length === 3 && tall.every(b => b[5] === 9), JSON.stringify(tall.map(b => b[5])));
}

// a narrow image stretched past its pixel height must never produce a zero-height crop (h=0 means "to the bottom")
{
  const out = kitty(fake(1, 3), 10, { cellW: 18, cellH: 36, maxRows: 4, pad: '' });
  const b = bands(out);
  check('no zero-height crop', b.length > 0 && b.every(x => x[3] >= 1), JSON.stringify(b));
  check('crops stay inside the image', b.every(x => x[1] >= 0 && x[1] + x[3] <= 3), JSON.stringify(b));
  check('every destination row is kept', b.reduce((a, x) => a + x[5], 0) === 15, JSON.stringify(b)); // 1x3 px at 10 columns is 15 rows
}

// image ids differ between runs, so a later tall image does not replace an earlier one in the same terminal
{
  const id = () => spawnSync(process.execPath, ['--input-type=module', '-e',
    `import {kitty} from './ezu.js'; const o = kitty(Buffer.from(${JSON.stringify([...fake(100, 900)])}), 6, {cellW: 18, cellH: 36, maxRows: 9, pad: ''}); process.stdout.write(/a=t,f=100,i=(\\d+)/.exec(o)[1])`],
    { cwd: here, encoding: 'utf8' }).stdout;
  const a = id(), b = id();
  check('image ids differ across runs', a && b && a !== b && +a > 0 && +b > 0, `${a} ${b}`);
}

// zero or non-finite sizes (a zero-width PNG, a zero-height cell from a broken probe) must not loop or grow without bound
for (const [name, w, h, cw, ch] of [['zero-width image', 0, 5, 18, 36], ['zero-height cell', 10, 5, 18, 0]]) {
  const r = spawnSync(process.execPath, ['--max-old-space-size=64', '--input-type=module', '-e',
    `import {kitty} from './ezu.js'; const b = Buffer.alloc(64); b.writeUInt32BE(${w}, 16); b.writeUInt32BE(${h}, 20); process.stdout.write(String(kitty(b, 6, {cellW: ${cw}, cellH: ${ch}, maxRows: 3, pad: ''}).length))`],
    { cwd: here, timeout: 8000, encoding: 'utf8' });
  check(`${name} terminates`, r.status === 0, `status ${r.status} signal ${r.signal}`);
}

// stretching a 1x3 image over 15 rows in 1-row windows shows each source row 5 times, not 3, 5 and 7
{
  const b = bands(kitty(fake(1, 3), 10, { cellW: 18, cellH: 36, maxRows: 1, pad: '' }));
  const per = [0, 1, 2].map(y => b.filter(x => x[1] === y).length);
  check('stretched rows are shared evenly', b.length === 15 && per.join() === '5,5,5', per.join());
  const one = bands(kitty(fake(1, 1), 10, { cellW: 18, cellH: 36, maxRows: 1, pad: '' }));
  check('1x1 image over 5 rows', one.length === 5 && one.every(x => x[1] === 0 && x[3] === 1), JSON.stringify(one));
}

process.exit(bad ? 1 : 0);
