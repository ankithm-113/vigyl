#!/usr/bin/env node
/*
 * Draws the app and tray icons from the same shapes as packages/web/app/icon.svg
 * (a rounded square, the four-pointed mark with its gradient, the dot) and
 * writes them as PNGs with real transparency. No image library: the shapes are
 * a rounded rect, one polygon of quadratic curves and a circle, rasterised with
 * 4x4 supersampling. The PNGs are committed; run this only to change them:
 *
 *   node packages/desktop/scripts/make-icons.js
 */
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const ROOT = path.join(__dirname, '..');

// The mark, in the SVG's 32x32 units: M4 6 6 4 Q16 13 26 4 L28 6 Q19 16 28 26 L26 28 Q16 19 6 28 L4 26 Q13 16 4 6
function markPolygon() {
  const pts = [];
  const quad = (p0, c, p1) => {
    for (let i = 1; i <= 24; i++) {
      const t = i / 24;
      const a = (1 - t) * (1 - t);
      const b = 2 * (1 - t) * t;
      const d = t * t;
      pts.push([a * p0[0] + b * c[0] + d * p1[0], a * p0[1] + b * c[1] + d * p1[1]]);
    }
  };
  pts.push([4, 6], [6, 4]);
  quad([6, 4], [16, 13], [26, 4]);
  pts.push([28, 6]);
  quad([28, 6], [19, 16], [28, 26]);
  pts.push([26, 28]);
  quad([26, 28], [16, 19], [6, 28]);
  pts.push([4, 26]);
  quad([4, 26], [13, 16], [4, 6]);
  return pts;
}

function crossings(poly, y) {
  const xs = [];
  for (let i = 0; i < poly.length; i++) {
    const [x0, y0] = poly[i];
    const [x1, y1] = poly[(i + 1) % poly.length];
    if ((y0 <= y && y1 > y) || (y1 <= y && y0 > y)) xs.push(x0 + ((y - y0) / (y1 - y0)) * (x1 - x0));
  }
  return xs.sort((a, b) => a - b);
}

function insideSpans(xs, x) {
  let inside = false;
  for (const c of xs) {
    if (c > x) break;
    inside = !inside;
  }
  return inside;
}

function inRoundedRect(x, y, size, r) {
  if (x < 0 || y < 0 || x > size || y > size) return false;
  const cx = Math.min(Math.max(x, r), size - r);
  const cy = Math.min(Math.max(y, r), size - r);
  return (x - cx) * (x - cx) + (y - cy) * (y - cy) <= r * r;
}

const BG = [0x0b, 0x0b, 0x10];
const FROM = [0xff, 0xff, 0xff];
const TO = [0xc1, 0xa0, 0xff];

/** kind: 'app' (full colour icon) or 'tray' (black mark with a hole, for macOS template images). */
function render(sizePx, kind) {
  const poly = markPolygon();
  const scale = 32 / sizePx;
  const S = 4;
  const out = Buffer.alloc(sizePx * sizePx * 4);
  for (let py = 0; py < sizePx; py++) {
    const rows = [];
    for (let sy = 0; sy < S; sy++) rows.push(crossings(poly, (py + (sy + 0.5) / S) * scale));
    for (let px = 0; px < sizePx; px++) {
      let r = 0, g = 0, b = 0, a = 0;
      for (let sy = 0; sy < S; sy++) {
        const y = (py + (sy + 0.5) / S) * scale;
        for (let sx = 0; sx < S; sx++) {
          const x = (px + (sx + 0.5) / S) * scale;
          const inDot = (x - 16) * (x - 16) + (y - 16) * (y - 16) <= (kind === 'tray' ? 3.6 * 3.6 : 3.1 * 3.1);
          const inMark = insideSpans(rows[sy], x);
          let c;
          if (kind === 'tray') {
            c = inMark && !inDot ? [0, 0, 0] : undefined;
          } else if (!inRoundedRect(x, y, 32, 7)) {
            c = undefined;
          } else if (inMark && !inDot) {
            // Gradient along (0,0) -> (0.8,1) of the box, as in the SVG.
            const t = Math.min(1, Math.max(0, (x * 0.8 + y * 1) / (32 * (0.8 * 0.8 + 1))));
            c = [0, 1, 2].map((i) => FROM[i] + (TO[i] - FROM[i]) * t);
          } else {
            c = BG;
          }
          if (c !== undefined) {
            r += c[0];
            g += c[1];
            b += c[2];
            a += 1;
          }
        }
      }
      const o = (py * sizePx + px) * 4;
      if (a > 0) {
        out[o] = Math.round(r / a);
        out[o + 1] = Math.round(g / a);
        out[o + 2] = Math.round(b / a);
      }
      out[o + 3] = Math.round((a / (S * S)) * 255);
    }
  }
  return out;
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

function png(sizePx, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(sizePx, 0);
  ihdr.writeUInt32BE(sizePx, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const raw = Buffer.alloc(sizePx * (sizePx * 4 + 1));
  for (let y = 0; y < sizePx; y++) {
    raw[y * (sizePx * 4 + 1)] = 0;
    rgba.copy(raw, y * (sizePx * 4 + 1) + 1, y * sizePx * 4, (y + 1) * sizePx * 4);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function write(rel, sizePx, kind) {
  const file = path.join(ROOT, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, png(sizePx, render(sizePx, kind)));
  console.log('wrote ' + rel + ' (' + sizePx + 'px, ' + kind + ')');
}

write('build/icon.png', 1024, 'app');
write('assets/trayTemplate.png', 16, 'tray');
write('assets/trayTemplate@2x.png', 32, 'tray');
write('assets/tray.png', 32, 'app');
