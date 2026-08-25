// Draws a placeholder images/icon.png (the Marketplace icon) with no image
// dependencies. This only runs when no icon exists yet — once a real icon is
// in place, `npm run generate` must never silently overwrite it. Pass
// --force to regenerate the placeholder deliberately.
//
//   node tools/generate-icon.mjs [--force]

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outputPath = path.join(root, 'images/icon.png');

if (fs.existsSync(outputPath) && !process.argv.includes('--force')) {
  console.log('images/icon.png already exists, leaving it alone (pass --force to regenerate the placeholder)');
  process.exit(0);
}
const SIZE = 256;
const SCALE = 4; // supersampling factor for smooth edges

const BACKGROUND = [26, 22, 18];
const ACCENT = [224, 123, 57];
const ACCENT_DIM = [140, 74, 33];

const width = SIZE * SCALE;
const canvas = new Float64Array(width * width * 3);
const coverage = new Float64Array(width * width);

function fill(x, y, color, alpha = 1) {
  if (x < 0 || y < 0 || x >= width || y >= width) return;
  const i = y * width + x;
  const c = coverage[i];
  const a = Math.min(1, c + alpha);
  for (let k = 0; k < 3; k++) {
    canvas[i * 3 + k] = canvas[i * 3 + k] * (1 - alpha) + color[k] * alpha;
  }
  coverage[i] = a;
}

function roundedRect(x0, y0, x1, y1, radius, color) {
  for (let y = Math.floor(y0); y < y1; y++) {
    for (let x = Math.floor(x0); x < x1; x++) {
      const dx = Math.max(x0 + radius - x, 0, x - (x1 - radius));
      const dy = Math.max(y0 + radius - y, 0, y - (y1 - radius));
      if (dx * dx + dy * dy <= radius * radius) fill(x, y, color);
    }
  }
}

/** Thick round-capped line segment. */
function stroke(ax, ay, bx, by, thickness, color) {
  const half = thickness / 2;
  const minX = Math.floor(Math.min(ax, bx) - half - 1);
  const maxX = Math.ceil(Math.max(ax, bx) + half + 1);
  const minY = Math.floor(Math.min(ay, by) - half - 1);
  const maxY = Math.ceil(Math.max(ay, by) + half + 1);
  const dx = bx - ax;
  const dy = by - ay;
  const lengthSquared = dx * dx + dy * dy || 1;
  for (let y = minY; y <= maxY; y++) {
    for (let x = minX; x <= maxX; x++) {
      const t = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / lengthSquared));
      const px = ax + t * dx;
      const py = ay + t * dy;
      const distance = Math.hypot(x - px, y - py);
      if (distance <= half) fill(x, y, color);
    }
  }
}

const S = SCALE;
roundedRect(0, 0, width, width, 48 * S, BACKGROUND);

// Subtle inner border.
const inset = 10 * S;
for (let y = inset; y < width - inset; y++) {
  for (let x = inset; x < width - inset; x++) {
    const onEdge =
      x < inset + 2 * S || x >= width - inset - 2 * S || y < inset + 2 * S || y >= width - inset - 2 * S;
    if (!onEdge) continue;
    const dx = Math.max(inset + 38 * S - x, 0, x - (width - inset - 38 * S));
    const dy = Math.max(inset + 38 * S - y, 0, y - (width - inset - 38 * S));
    if (dx * dx + dy * dy <= (38 * S) ** 2) fill(x, y, ACCENT_DIM, 0.55);
  }
}

// `< / >` chevrons with a slash between them.
const thickness = 17 * S;
const midY = 108 * S;
stroke(92 * S, 74 * S, 56 * S, midY, thickness, ACCENT);
stroke(56 * S, midY, 92 * S, 142 * S, thickness, ACCENT);
stroke(164 * S, 74 * S, 200 * S, midY, thickness, ACCENT);
stroke(200 * S, midY, 164 * S, 142 * S, thickness, ACCENT);
stroke(140 * S, 66 * S, 116 * S, 150 * S, thickness * 0.8, ACCENT_DIM);

// Prompt bar underneath.
roundedRect(56 * S, 176 * S, 200 * S, 192 * S, 8 * S, ACCENT);

// Downsample to the final resolution.
const out = Buffer.alloc(SIZE * SIZE * 4);
for (let y = 0; y < SIZE; y++) {
  for (let x = 0; x < SIZE; x++) {
    let r = 0;
    let g = 0;
    let b = 0;
    let a = 0;
    for (let sy = 0; sy < S; sy++) {
      for (let sx = 0; sx < S; sx++) {
        const i = (y * S + sy) * width + (x * S + sx);
        r += canvas[i * 3];
        g += canvas[i * 3 + 1];
        b += canvas[i * 3 + 2];
        a += coverage[i];
      }
    }
    const n = S * S;
    const index = (y * SIZE + x) * 4;
    const alpha = a / n;
    // Un-premultiply so the rounded corners stay clean against any backdrop.
    out[index] = alpha > 0 ? Math.round(Math.min(255, r / n / alpha)) : 0;
    out[index + 1] = alpha > 0 ? Math.round(Math.min(255, g / n / alpha)) : 0;
    out[index + 2] = alpha > 0 ? Math.round(Math.min(255, b / n / alpha)) : 0;
    out[index + 3] = Math.round(alpha * 255);
  }
}

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

writePng(outputPath, out, SIZE, SIZE);
console.log('wrote images/icon.png');

function writePng(file, rgba, w, h) {
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (w * 4 + 1)] = 0; // filter: none
    rgba.copy(raw, y * (w * 4 + 1) + 1, y * w * 4, (y + 1) * w * 4);
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // colour type RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const chunks = [
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ];
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, Buffer.concat(chunks));
}

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body) >>> 0, 0);
  return Buffer.concat([length, body, crc]);
}

function crc32(buffer) {
  let c = -1;
  for (const byte of buffer) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return c ^ -1;
}
