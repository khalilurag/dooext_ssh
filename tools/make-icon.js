#!/usr/bin/env node
'use strict';

/**
 * Generates build/icon.ico and build/icon.png without any image dependency:
 * a 256x256 purple tile with a pink ring ("O"), written as a PNG by hand and
 * wrapped in a single-image ICO container.
 */

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const SIZE = 256;

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(buf) {
  let c = -1;
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, crc]);
}

function encodePng(rgba, size) {
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y += 1) {
    raw[y * (size * 4 + 1)] = 0; // filter: none
    rgba.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return Buffer.concat([
    signature,
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function mix(a, b, t) {
  return [
    Math.round(a[0] + (b[0] - a[0]) * t),
    Math.round(a[1] + (b[1] - a[1]) * t),
    Math.round(a[2] + (b[2] - a[2]) * t),
  ];
}

function render(size) {
  const rgba = Buffer.alloc(size * size * 4);
  const s = size / 256;
  const radius = 56 * s;
  const cx = size / 2;
  const cy = size / 2;
  const inner = 52 * s;
  const outer = 78 * s;
  const top = [42, 17, 82];
  const bottom = [17, 7, 38];
  const pink = [255, 79, 163];
  const pinkLight = [255, 140, 200];

  const insideRounded = (x, y) => {
    const dx = Math.max(radius - x, x - (size - radius), 0);
    const dy = Math.max(radius - y, y - (size - radius), 0);
    return Math.hypot(dx, dy) <= radius;
  };

  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const i = (y * size + x) * 4;
      const inTile = insideRounded(x + 0.5, y + 0.5);
      if (!inTile) continue;

      let color = mix(top, bottom, y / size);
      const dist = Math.hypot(x + 0.5 - cx, y + 0.5 - cy);
      const t = (dist - inner) / (outer - inner);
      if (t > 0 && t < 1) {
        // antialias the ring edges over two pixels
        const edge = Math.min(t / 0.12, (1 - t) / 0.12, 1);
        color = mix(color, mix(pink, pinkLight, t), Math.max(0, Math.min(1, edge)));
      }

      rgba[i] = color[0];
      rgba[i + 1] = color[1];
      rgba[i + 2] = color[2];
      rgba[i + 3] = 255;
    }
  }
  return rgba;
}

function encodeIco(pngBuf, size) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type: icon
  header.writeUInt16LE(1, 4); // image count
  const entry = Buffer.alloc(16);
  entry[0] = size >= 256 ? 0 : size; // 0 means 256
  entry[1] = size >= 256 ? 0 : size;
  entry[2] = 0; // palette
  entry[3] = 0; // reserved
  entry.writeUInt16LE(1, 4); // color planes
  entry.writeUInt16LE(32, 6); // bits per pixel
  entry.writeUInt32LE(pngBuf.length, 8); // byte size of the embedded PNG
  entry.writeUInt32LE(22, 12); // offset = header + one entry
  return Buffer.concat([header, entry, pngBuf]);
}

function main() {
  const outDir = path.join(__dirname, '..', 'build');
  fs.mkdirSync(outDir, { recursive: true });

  const png256 = encodePng(render(256), 256);
  fs.writeFileSync(path.join(outDir, 'icon.png'), png256);
  fs.writeFileSync(path.join(outDir, 'icon.ico'), encodeIco(png256, 256));
  fs.writeFileSync(path.join(outDir, 'icon-64.png'), encodePng(render(64), 64));
  console.log(`wrote ${path.join(outDir, 'icon.ico')} (${encodeIco(png256, 256).length} bytes)`);
}

if (require.main === module) main();

module.exports = { encodePng, encodeIco, render };
