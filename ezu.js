#!/usr/bin/env node
// Render Mermaid and Markdown to the terminal (Ghostty / kitty graphics protocol).
// usage: ezu [file] [--light | --dark] [--md] [--width N | -w N] [--png out.png]
//   stdin if no file; .md files are markdown; theme follows the terminal background unless forced
//   env EZU_GRAPHICS=on|off overrides graphics detection (on also keeps links and images when piped)
import { render } from 'pele';
import { Resvg } from '@resvg/resvg-js';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash, randomBytes } from 'node:crypto';
import { DOMParser, XMLSerializer } from '@xmldom/xmldom';
import { Marked } from 'marked';
import { markedTerminal } from 'marked-terminal';
import markedFootnote from 'marked-footnote';
import chalk from 'chalk';
import wrap from 'wrap-ansi';
import { pathToFileURL, fileURLToPath } from 'node:url';

const DARK = { bg: '#1e1e2e', fg: '#e6e6ef', muted: '#9a9ab0', line: '#b4b4c8', surface: '#2b2b3d',
  'surface-alt': '#363650', border: '#5a5a78', accent: '#7aa2f7' };
// Chart series colors: OKLCH hue steps at one lightness and chroma, so no slice outshouts another.
// Dark L=0.74 C=0.11 (6.7:1 or more on bg), light L=0.55 C=0.13.
const series = list => Object.fromEntries(list.map((c, i) => [`series-${i + 1}`, c]));
const DARK_SERIES = series(['#85abf0', '#de9a60', '#76be86', '#e88f87', '#c097df', '#3ebfc6', '#c0aa54', '#df8db5']);
const LIGHT_SERIES = series(['#466fbd', '#aa5910', '#298646', '#b14e49', '#8959aa', '#00878f', '#8a6f00', '#a84e7c']);
const LIGHT = { bg: '#ffffff', fg: '#1f1f1f', muted: '#6e6e6e', line: '#1f1f1f', surface: '#f3f3f3',
  'surface-alt': '#e6e6e6', border: '#8a8a8a', accent: '#5b7bd5' };

// untrusted text must not carry terminal control sequences (OSC 52, title set, ...); keep \n and \t
export const strip = t => t.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '');

// resvg can't resolve CSS var(); inline theme values, then the --_x indirections.
export function flatten(svg, theme) {
  svg = svg.replace(/var\(--pele-([\w-]+),\s*([^()]*)\)/g, (_, k, fb) => theme[k] ?? fb);
  const defs = Object.fromEntries([...svg.matchAll(/(--_\w+):([^;"]+)/g)].map(m => [m[1], m[2]]));
  for (let i = 0; i < 3; i++) svg = svg.replace(/var\((--_\w+)\)/g, (_, k) => defs[k] ?? 'currentColor');
  return svg;
}

// resvg loads any non-data href as a local path (absolute paths included) and resvg-js can't turn that off,
// so SVG that came from untrusted text, whether pele output or an .svg file, is neutralized twice:
//  1. selfContained(): parse with a real XML parser, check every attribute of every element (any namespace
//     prefix) whose name ends in href, then re-serialize. resvg then reads our own canonical output, so what
//     was validated is what it interprets; a regex can't promise that (one attribute's value can swallow
//     another's `href="`). Only size-capped PNG data: URIs and simple #ids survive, http(s)/mailto links (meaningless in a
//     raster) become "#", anything else is refused. DOCTYPE/entities and processing instructions are dropped.
//  2. withEmptyCwd(): resvg parses (and loads images) in its constructor against the process cwd, so
//     parsing and rendering run from an empty temp directory and a missed relative path finds nothing.
export function selfContained(svg) {
  if (/<!DOCTYPE|<!ENTITY/.test(svg)) throw new Error('svg with DOCTYPE or entities refused');
  const doc = new DOMParser({ onError: (level, msg) => { if (level !== 'warning') throw new Error('svg is not well-formed: ' + msg); } })
    .parseFromString(svg, 'image/svg+xml');
  const walk = el => {
    for (const a of Array.from(el.attributes)) {
      if (!/href$/i.test(a.name) && a.localName !== 'href') continue;
      if (/^#[\w-]*$/.test(a.value)) continue;
      if (/^data:/.test(a.value)) { // resvg decodes embedded rasters: only PNGs whose IHDR is within the pixel cap
        const m = /^data:image\/png;base64,([A-Za-z0-9+/]{32})/.exec(a.value);
        const h = m && Buffer.from(m[1], 'base64');
        if (!h || h.readUInt32BE(16) > 8000 || h.readUInt32BE(20) > 8000) throw new Error('svg with an unsafe data URI refused');
        continue;
      }
      if (/^(https?:\/\/|mailto:)/.test(a.value)) a.value = '#';
      else throw new Error('svg with an external reference refused');
    }
    for (const n of Array.from(el.childNodes)) if (n.nodeType === 1) walk(n);
  };
  if (!doc.documentElement) throw new Error('svg is empty');
  for (const n of Array.from(doc.childNodes)) if (n.nodeType === 7) doc.removeChild(n);
  walk(doc.documentElement);
  return new XMLSerializer().serializeToString(doc);
}

export function withEmptyCwd(fn) {
  const prev = process.cwd(), empty = fs.mkdtempSync(path.join(os.tmpdir(), 'ezu-'));
  try { process.chdir(empty); return fn(); } finally { process.chdir(prev); fs.rmSync(empty, { recursive: true, force: true }); }
}

export const svgToPng = (svg, opts) => withEmptyCwd(() => new Resvg(selfContained(svg), opts).render().asPng());

// Scanning every system font costs ~200 ms per Resvg, i.e. per diagram, and a Resvg is built for each one.
// Load only what the text needs: Arial for ASCII; otherwise Arial first (ASCII runs stay fast, laying them out
// with Arial Unicode alone was ~4x slower) plus Arial Unicode as glyph fallback (CJK, arrows, dashes).
// Without those files (other platforms) it still scans system fonts.
const FONT_DIRS = ['/System/Library/Fonts/Supplemental/', '/Library/Fonts/'];
export function fontOptions(svg, dirs = FONT_DIRS) {
  const find = name => dirs.map(d => d + name).find(f => fs.existsSync(f));
  const arial = find('Arial.ttf'), wide = find('Arial Unicode.ttf');
  const need = /[^\x00-\x7f]/.test(svg) ? [arial, wide] : [arial];
  return need.every(Boolean) ? { loadSystemFonts: false, fontFiles: need } : { loadSystemFonts: true };
}

function renderPng(text, light) {
  const theme = light ? { ...LIGHT, ...LIGHT_SERIES } : { ...DARK, ...DARK_SERIES };
  const { svg } = render(text);
  const flat = flatten(selfContained(svg), theme);
  if (/var\(/.test(flat)) throw new Error('unresolved var() in svg');
  return svgToPng(flat, { background: theme.bg, fitTo: { mode: 'zoom', value: 2 }, font: fontOptions(flat) });
}

// Render cache. The key covers everything that changes the picture: the text, the theme, this file, the
// pele and resvg builds, and the font files (path, size, mtime). A planted or truncated entry is not served:
// it must be a PNG, otherwise it is re-rendered. Entries are written to a temp file and renamed into place,
// the directory is 0700, and the oldest entries go once there are more than EZU_CACHE_MAX (default 200).
// ponytail: eviction races between processes may drop a few extra entries; that costs a re-render, not correctness.
const stamp = f => { try { const t = fs.statSync(f); return `${f}:${t.size}:${t.mtimeMs}`; } catch { return ''; } };
const resolved = m => { try { return fileURLToPath(import.meta.resolve(m)); } catch { return m; } };
let selfStamp = null;
const buildId = () => selfStamp ??= [fileURLToPath(import.meta.url), resolved('pele'), resolved('@resvg/resvg-js')].map(stamp).join('|');
// "" when either face is missing: fontOptions then falls back to scanning system fonts, which this key cannot see
export const fontId = (dirs = FONT_DIRS) => {
  const ids = ['Arial.ttf', 'Arial Unicode.ttf'].map(n => { const f = dirs.map(d => d + n).find(f => fs.existsSync(f)); return f ? stamp(f) : ''; });
  return ids.every(Boolean) ? ids.join('|') : '';
};
// null = not cacheable: unknown fonts mean system-font fallback, whose files this key cannot see
export const cacheKey = (text, light, fonts = fontId()) => !fonts ? null :
  createHash('sha256').update(JSON.stringify([text, !!light, fonts, buildId()])).digest('hex');
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_END = Buffer.from([0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]); // IEND chunk
const wholePng = b => b.length > 100 && b.subarray(0, 8).equals(PNG_MAGIC) && b.subarray(-12).equals(PNG_END);
const CACHED = /^ezu-[0-9a-f]{64}\.png$/; // only files the cache wrote itself are ever evicted, never other apps' hash-named files
// Pele draws the current date (Gantt's today marker), so such a picture is stale tomorrow
const readsClock = text => /\bgantt\b/i.test(text); // anywhere: an init directive can share the line with the keyword
const cacheDir = () => process.env.EZU_CACHE_DIR
  || path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'), 'ezu');

// ours alone: owned by this user and closed to group and others, else anyone could plant a picture
const ownPrivate = dir => { try { const t = fs.statSync(dir); return t.uid === process.getuid?.() && !(t.mode & 0o077); } catch { return false; } };

export function toPng(text, { light = false } = {}) {
  const key = process.env.EZU_NO_CACHE && process.env.EZU_NO_CACHE !== '0' ? null : cacheKey(text, light);
  if (!key || readsClock(text)) return renderPng(text, light);
  const dir = cacheDir(), file = path.join(dir, `ezu-${key}.png`);
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (!ownPrivate(dir)) return renderPng(text, light);
    const hit = fs.readFileSync(file);
    if (wholePng(hit)) return hit;
  } catch {}
  const png = renderPng(text, light);
  try {
    if (!ownPrivate(dir)) return png;
    const tmp = path.join(dir, `.${randomBytes(6).toString('hex')}.tmp`);
    try { fs.writeFileSync(tmp, png, { mode: 0o600 }); fs.renameSync(tmp, file); }
    finally { fs.rmSync(tmp, { force: true }); }
    evict(dir);
  } catch {} // a read-only or full disk must never break rendering
  return png;
}

function evict(dir) {
  const max = +process.env.EZU_CACHE_MAX || 200;
  const all = fs.readdirSync(dir).filter(f => CACHED.test(f));
  if (all.length <= max) return;
  const age = f => { try { return fs.statSync(path.join(dir, f)).mtimeMs; } catch { return 0; } }; // another process may have removed it
  all.map(f => [f, age(f)]).sort((a, b) => a[1] - b[1])
    .slice(0, all.length - max).forEach(([f]) => fs.rmSync(path.join(dir, f), { force: true }));
}

// Links and images must not go through marked-terminal / wrap-ansi as real escapes: they would count as
// visible text and be split across lines. The renderers emit zero-width SGR-shaped markers instead
// (ESC[951;<n>m link open, ESC[952m link close, ESC[953;<n>m image) and indent() swaps them for the real
// OSC 8 / kitty sequences after wrapping. ESC is stripped from the source first, so input can't forge one.
export const URLS = [];
export const IMAGES = [];
const OSC = u => `\x1b]8;;${u}\x07`;
const ANSI = /\x1b\[[\d;]*m/g;

// index in raw after n visible characters; SGR sequences are zero width
function splitAt(raw, n) {
  const sgr = /\x1b\[[\d;]*m/y;
  let i = 0, seen = 0;
  while (i < raw.length && seen < n) {
    sgr.lastIndex = i;
    const m = sgr.exec(raw);
    if (m) i += m[0].length; else { i++; seen++; }
  }
  return i;
}

// Hard-wrap by display width with a hanging indent: continuation lines keep the line's leading
// spaces / quote bars and align under the text after a list bullet. Table rows are left alone,
// since cutting a box row shatters the table.
export function wrapText(text, w) {
  return text.split('\n').map(raw => {
    const v = raw.replace(ANSI, '');
    if (!v.trim() || /^ *[┌├└][─┬┼┴┤┐┘]*$|^ *│.*│$/.test(v)) return raw;
    const lead = v.match(/^[ │]*((?:[*+-]|\d+\.) )?/);
    const i = splitAt(raw, lead[0].length);
    const cont = lead[0].replace(/[*+\-\d.]/g, ' ').replace(/│/g, chalk.gray('│'));
    const [first, ...rest] = wrap(raw.slice(i), Math.max(w - lead[0].length, 20), { hard: true, trim: false }).split('\n');
    return [raw.slice(0, i) + first, ...rest.map(r => cont + r)].join('\n');
  }).join('\n');
}

// Indent each line and resolve markers. A wrapped line inherits open styles from the previous one,
// which would drag the margin into an open hyperlink or underline; close them around the margin and
// restore after it.
export function indent(text, pad) {
  let link = null, ul = false;
  return text.split('\n').map(line => {
    if (!line) return line;
    const head = (ul ? '\x1b[24m' : '') + pad + (ul ? '\x1b[4m' : '') + (link ? OSC(link) : '');
    const body = line.replace(/\x1b\[951;(\d+)m|\x1b\[952m|\x1b\[953;(\d+)m|\x1b\[([\d;]*)m/g, (m, url, img, sgr) => {
      if (url !== undefined) return OSC(link = URLS[url]);
      if (img !== undefined) return IMAGES[img];
      if (m === '\x1b[952m') { link = null; return OSC(''); }
      for (const c of sgr.split(';')) { if (c === '' || c === '0' || c === '24') ul = false; else if (c === '4') ul = true; }
      return m;
    });
    return head + body + (link ? OSC('') : '');
  }).join('\n');
}

// columns to occupy: natural size (px / cell width), never wider than the terminal
export const fit = (px, termCols, cellW) => Math.min(termCols, Math.max(1, Math.ceil(px / cellW)));

// One raw-mode round trip: cell size (CSI 16 t), background colour (OSC 11), a kitty graphics query,
// then device attributes (CSI c). Terminals answer in order, so the attributes reply ends the wait and
// a graphics reply counts only when it came first.
const PROBE = '\x1b[16t\x1b]11;?\x07\x1b_Gi=31,s=1,v=1,a=q,t=d,f=24;AAAA\x1b\\\x1b[c';
const DA = /\x1b\[\?[\d;]*c/;

function probe() {
  if (!process.stdin.isTTY || !process.stdout.isTTY) return Promise.resolve(null);
  return new Promise(done => {
    let buf = '';
    const finish = v => { clearTimeout(t); process.stdin.off('data', on); process.stdin.setRawMode(false); process.stdin.pause(); done(v); };
    const on = d => { buf += d; if (DA.test(buf)) finish(buf); };
    const t = setTimeout(() => finish(buf || null), 150);
    process.stdin.setRawMode(true); process.stdin.resume(); process.stdin.on('data', on);
    process.stdout.write(PROBE);
  });
}

// kitty graphics support from the probe reply: true / false, or null when the terminal said nothing
function replyGraphics(reply) {
  const da = reply.search(DA), ok = reply.indexOf('_Gi=31;OK');
  if (ok >= 0 && (da < 0 || ok < da)) return true;
  return da >= 0 ? false : null;
}

const envGraphics = env => !!env.KITTY_WINDOW_ID || /^(ghostty|kitty|wezterm)$/i.test(env.TERM_PROGRAM ?? '')
  || /kitty|ghostty/i.test(env.TERM ?? '');

// relative luminance of an OSC 11 reply (rgb:RRRR/GGGG/BBBB, 1-4 hex digits per channel), or null
function bgLuminance(reply) {
  const m = /\x1b\]11;rgb:([\da-f]{1,4})\/([\da-f]{1,4})\/([\da-f]{1,4})/i.exec(reply);
  if (!m) return null;
  const [r, g, b] = m.slice(1).map(h => parseInt(h, 16) / (16 ** h.length - 1));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

// Single decision point: probe reply (or null), environment and whether stdout is a terminal in,
// capabilities out. EZU_GRAPHICS wins; a pipe gets no graphics; a silent terminal falls back to env hints.
export function resolveCaps({ reply = null, env = {}, tty = false }) {
  const r = reply ?? '';
  const cell = /\x1b\[6;\d+;(\d+)t/.exec(r);
  const forced = env.EZU_GRAPHICS === 'on' ? true : env.EZU_GRAPHICS === 'off' ? false : null;
  const lum = bgLuminance(r);
  return {
    cellW: cell ? +cell[1] : 18, // 18px ~ retina cell, for terminals without CSI 16 t
    cellH: cell ? +/\x1b\[6;(\d+);/.exec(r)[1] : 36,
    light: lum !== null && lum > 0.5,
    graphics: forced ?? (tty ? replyGraphics(r) ?? envGraphics(env) : false),
  };
}

// kitty graphics: PNG payload in <=4096-byte base64 chunks; cols sets display width (rows keep aspect).
// With band = {cellW, cellH, maxRows, pad}, an image taller than maxRows is transmitted once (a=t) and placed
// as contiguous bands (a=p with a source crop), each at most maxRows tall: a single tall placement runs past
// the window and covers the text and prompt after it (seen in Ghostty; sending r= did not help).
// ids start at a random point so a later run in the same terminal does not replace an earlier image
let nextImageId = 1 + (randomBytes(4).readUInt32BE(0) >>> 2);
export function kitty(png, cols, band) {
  const b64 = png.toString('base64'), w = png.readUInt32BE(16), h = png.readUInt32BE(20);
  const rows = band && cols ? Math.ceil(h * cols * band.cellW / (w * band.cellH)) : 0;
  const step = Math.max(1, Math.floor(band?.maxRows) || 1); // a window of 3 rows or fewer still advances
  const sliced = Number.isFinite(rows) && rows > step; // zero width or zero cell height gives Infinity: send it whole
  const id = nextImageId++;
  let out = '';
  for (let i = 0; i < b64.length; i += 4096) {
    const more = i + 4096 < b64.length ? 1 : 0;
    const head = i ? '' : sliced ? `a=t,f=100,i=${id},q=2,` : `a=T,f=100,${cols ? `c=${cols},` : ''}`;
    out += `\x1b_G${head}m=${more};${b64.slice(i, i + 4096)}\x1b\\`;
  }
  if (!sliced) return out + '\n';
  const placements = [];
  for (let row = 0; row < rows; row += step) {
    const end = Math.min(row + step, rows), y = Math.round(row * h / rows), bh = Math.round(end * h / rows) - y;
    // h=0 would mean "to the bottom" to kitty; an image stretched past its pixel height has rows with no pixels of their own, so they repeat the nearest source row
    // no pixel of its own: take the source row under the middle of this band, so stretched rows are shared evenly
    const sy = bh >= 1 ? y : Math.min(h - 1, Math.floor((row + end) / 2 * h / rows));
    placements.push(`\x1b_Ga=p,i=${id},x=0,y=${sy},w=${w},h=${Math.max(1, bh)},c=${cols},r=${end - row},q=2\x1b\\`);
  }
  return out + placements.join('\n' + band.pad) + '\n';
}

// Local png/svg inside the document's own directory tree only. Remote URLs, other schemes, absolute
// paths, ".." escapes and symlinks that leave the tree stay text, so a document can't make the viewer
// fetch or display arbitrary files. Reads are bounded and non-blocking (a FIFO would hang), SVG canvases
// are size-capped, and SVGs are neutralized by selfContained / withEmptyCwd.
// Returns PNG bytes or null.
const MAX_BYTES = 20e6, MAX_PX = 4000;
function loadImage(href, baseDir) {
  let p; try { p = decodeURI(href); } catch { return null; }
  if (/^[a-z][a-z\d+.-]*:/i.test(p) || path.isAbsolute(p)) return null;
  let fd;
  try {
    const real = fs.realpathSync(path.resolve(baseDir, p));
    const rel = path.relative(fs.realpathSync(baseDir), real);
    if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
    fd = fs.openSync(real, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > MAX_BYTES) return null;
    const b = Buffer.alloc(st.size);
    for (let n = 0, r = 1; n < st.size && r; n += r) r = fs.readSync(fd, b, n, st.size - n, n);
    if (b.subarray(1, 4).toString() === 'PNG') return b.readUInt32BE(16) > 8000 || b.readUInt32BE(20) > 8000 ? null : b;
    if (!/\.svg$/i.test(real)) return null;
    const text = b.toString();
    const opts = { font: fontOptions(text) };
    const { width, height } = withEmptyCwd(() => new Resvg(selfContained(text), opts)); // parses only; the pixmap is allocated on render
    if (!(width > 0 && height > 0) || width * height > 16e6) return null;
    return svgToPng(text, { ...opts, fitTo: { mode: 'zoom', value: Math.min(2, MAX_PX / Math.max(width, height)) } });
  } catch { return null; } finally { if (fd !== undefined) fs.closeSync(fd); }
}

const mermaidNote = chalk.dim('mermaid diagram (terminal graphics unavailable), source:');

export function renderMarkdown(src, { W, PAD, cols, cellW, cellH, rows, baseDir, light, graphics, links }) {
  URLS.length = IMAGES.length = 0;
  const img = png => { IMAGES.push(kitty(png, fit(png.readUInt32BE(16), cols - 2 * PAD.length, cellW), { cellW, cellH, maxRows: rows - 3, pad: PAD }).slice(0, -1)); return `\n\x1b[953;${IMAGES.length - 1}m\n\n`; };

  // marked-terminal keeps a reference to tableOptions, so mutating it per table sets cli-table3 options
  const tableOptions = { style: { head: ['bold'], border: ['grey'] } };
  const ext = markedTerminal({
    reflowText: false, // wrapText below owns wrapping, so list/quote continuation lines can hang
    // three tones: bold for headings, default for body, grey for secondary
    firstHeading: chalk.bold, heading: chalk.bold, link: chalk.cyan, href: chalk.gray.underline,
    tableOptions,
  });
  const r = ext.renderer, orig = { ...r };

  r.table = function (t) { // right-align numeric columns (marked-terminal has no alignment support)
    tableOptions.colAligns = t.header.map((_, c) => t.align[c] ??
      (t.rows.every(row => /^[\s$€£¥+-]*[\d,.]+%?\s*$/.test(row[c].text)) ? 'right' : 'left'));
    return orig.table.call(this, t);
  };
  r.link = function (t) { // untrusted hrefs: http(s)/mailto only, URL-normalized
    const out = orig.link.call(this, t);
    let u; try { u = new URL(t.href); } catch { return out; }
    if (!links) return out;
    if (!['http:', 'https:', 'mailto:'].includes(u.protocol) || URLS.length > 999) return out;
    URLS.push(u.href);
    return `\x1b[951;${URLS.length - 1}m${out}\x1b[952m`;
  };
  r.code = function (t) { // ```mermaid in any fence form, nested anywhere; a broken diagram stays local
    if (!/^mermaid(\s|$)/.test(t.lang ?? '')) return orig.code.call(this, t);
    if (!graphics) return mermaidNote + '\n' + orig.code.call(this, { ...t, lang: '' });
    try { return img(toPng(t.text, { light })); } catch (e) {
      return chalk.dim('mermaid error: ' + strip(String(e.message).split('\n')[0])) + '\n' + orig.code.call(this, { ...t, lang: '' });
    }
  };
  r.image = function (t) {
    const png = !graphics || IMAGES.length > 999 ? null : loadImage(t.href, baseDir);
    return png ? img(png) : orig.image.call(this, t);
  };
  r.text = function (t) { // a tight list item is a text token that carries its inline tokens; marked-terminal prints t.text raw
    return t.tokens ? this.parser.parseInline(t.tokens) : orig.text.call(this, t);
  };
  r.html = t => t.text.replace(/<!--[\s\S]*?-->/g, '').replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]*>/g, '');
  r.blockquote = function (t) { // a bar per nesting level marks the quoted region
    const inner = this.parser.parse(t.tokens).trim();
    return inner.split('\n').map(l => chalk.gray('│ ') + chalk.italic(l)).join('\n') + '\n\n';
  };
  r.hr = () => '\n' + chalk.dim('─'.repeat(W)) + '\n\n';
  r.list = function (t) { // marked-terminal always numbers from 1
    // colour leaves whitespace-only lines between nested items; drop them
    const out = orig.list.call(this, t).replace(/^(?: |\x1b\[(?!95[123][;m])[0-9;]*m)+\n/gm, '');
    if (!t.ordered || t.start === 1 || t.start === '') return out;
    const lead = Math.min(...[...out.matchAll(/^( *)\d+\. /gm)].map(m => m[1].length));
    return out.replace(/^( *)(\d+)\. /gm, (m, sp, n) => sp.length === lead ? `${sp}${+n + t.start - 1}. ` : m);
  };

  const md = new Marked(ext, {
    // soft line breaks join into one line (CommonMark); hard breaks are separate br tokens
    walkTokens: t => {
      if (t.type === 'text' && !t.tokens) t.text = t.text.replace(/\n/g, ' ');
      // task boxes become plain leading text, so tight and loose items render the same
      if (t.type === 'list_item' && t.task) {
        const first = t.tokens.find(x => x.tokens);
        if (first) first.tokens.unshift({ type: 'text', raw: '', text: t.checked ? '[x] ' : '[ ] ' });
        t.task = false;
      }
    },
  });
  md.use(markedFootnote(), { extensions: [ // render footnotes as superscripts plus a numbered list
    { name: 'footnoteRef', renderer: t => [...t.id].map(d => '⁰¹²³⁴⁵⁶⁷⁸⁹'[d]).join('') },
    { name: 'footnotes', renderer(t) {
      const items = t.items.map(i => `${i.refs[0].id}. ${this.parser.parse(i.content).trim()}`);
      return items.length ? `\n${chalk.dim('─'.repeat(12))}\n\n${items.join('\n')}\n\n` : '';
    } },
  ] });
  return indent(wrapText(md.parse(strip(src)), W), PAD);
}

// import.meta.main exists in Node >= 24.2 and Bun (a compiled binary's argv[1] isn't the script path).
// Older Node falls back to comparing paths; argv[1] isn't a file when a script is piped to node ("-").
const isMain = import.meta.main ?? (() => {
  try { return import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href; } catch { return false; }
})();
const USAGE = 'usage: ezu [file] [--light | --dark] [--md] [--width N | -w N] [--png out.png]';

function parseArgs(argv) {
  const a = [...argv];
  const take = names => { const i = a.findIndex(x => names.includes(x)); return i < 0 ? undefined : a.splice(i, 2)[1] ?? ''; };
  const pngOut = take(['--png']) ?? null;
  const width = take(['--width', '-w']);
  if (width !== undefined && !/^\d+$/.test(width)) throw new Error('invalid width');
  return {
    pngOut, md: a.includes('--md'), file: a.find(x => !x.startsWith('--')),
    width: width === undefined ? null : +width,
    light: a.includes('--light') ? true : a.includes('--dark') ? false : null, // null: ask the terminal
  };
}

async function main() {
  const PAD = '  '; // left margin so nothing touches the window edge
  const tty = !!process.stdout.isTTY, cols = process.stdout.columns || 80;
  const args = parseArgs(process.argv.slice(2));
  if (!args.file && process.stdin.isTTY) { console.error(USAGE); process.exit(1); }
  const caps = resolveCaps({ reply: args.pngOut ? null : await probe(), env: process.env, tty });
  const light = args.light ?? caps.light;
  const room = cols - 2 * PAD.length;
  const W = args.width === null ? Math.min(room, 70) : args.width || room; // content width
  const src = fs.readFileSync(args.file ?? 0, 'utf8');
  if ((args.md || /\.(md|markdown)$/i.test(args.file ?? '')) && !args.pngOut) {
    process.stdout.write(renderMarkdown(src, { W, PAD, cols, cellW: caps.cellW, cellH: caps.cellH, rows: process.stdout.rows || 40, light, graphics: caps.graphics,
      links: tty || process.env.EZU_GRAPHICS === 'on', // no process.exit: let a pipe drain
      baseDir: args.file ? path.dirname(path.resolve(args.file)) : process.cwd() }));
    return;
  }
  if (tty && !caps.graphics && !args.pngOut) { process.stdout.write(`${PAD}${mermaidNote}\n${src.trimEnd()}\n`); return; }
  const png = toPng(src, { light });
  if (args.pngOut) fs.writeFileSync(args.pngOut, png);
  else if (tty) process.stdout.write(PAD + kitty(png, fit(png.readUInt32BE(16), room, caps.cellW), { cellW: caps.cellW, cellH: caps.cellH, maxRows: (process.stdout.rows || 40) - 3, pad: PAD }));
  else process.stdout.write(png);
}

if (isMain) {
  try { await main(); } catch (e) { console.error('ezu:', strip(String(e.message))); process.exit(1); }
}
