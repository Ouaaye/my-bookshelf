// 一次性生成 PWA 图标：纯 Node（zlib + fs），不引第三方依赖。
// 用法：node scripts/gen-icons.mjs
// 输出：src/public/img/icon-192.png、src/public/img/icon-512.png
// 画法与 src/public/img/icon.svg 一致：米色圆角底 + 棕色书架 + 三本书脊。

import zlib from 'node:zlib';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT_DIR = path.join(ROOT, 'src', 'public', 'img');
const BASE = 192; // 设计坐标以 192 为基准，按目标尺寸整体缩放

const COLORS = {
  background: [233, 226, 212, 255], // #e9e2d4
  frame: [154, 91, 50, 255],        // #9a5b32
  spineDark: [122, 69, 38, 255],    // #7a4526
  spineMid: [138, 80, 41, 255],     // #8a5029
  spineLight: [169, 107, 61, 255],  // #a96b3d
  line: [246, 243, 236, 255]        // #f6f3ec
};

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([length, typeBuf, data, crc]);
}

function encodePng(size, pixels) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;  // bit depth
  ihdr[9] = 6;  // color type: RGBA
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  const stride = size * 4;
  const raw = Buffer.alloc((stride + 1) * size);
  for (let y = 0; y < size; y++) {
    raw[y * (stride + 1)] = 0; // filter type 0 (None)
    pixels.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }

  return Buffer.concat([
    PNG_SIGNATURE,
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0))
  ]);
}

function setPixel(pixels, size, x, y, [r, g, b, a]) {
  if (x < 0 || y < 0 || x >= size || y >= size) return;
  const i = (y * size + x) * 4;
  pixels[i] = r;
  pixels[i + 1] = g;
  pixels[i + 2] = b;
  pixels[i + 3] = a;
}

// 以 192 设计坐标画圆角矩形，内部按 size/192 缩放
function fillRoundRect(pixels, size, x, y, w, h, radius, color) {
  const s = size / BASE;
  const x0 = x * s, y0 = y * s, x1 = (x + w) * s, y1 = (y + h) * s, r = radius * s;
  for (let py = Math.floor(y0); py < Math.ceil(y1); py++) {
    for (let px = Math.floor(x0); px < Math.ceil(x1); px++) {
      const cx = px + 0.5, cy = py + 0.5;
      if (cx < x0 || cx > x1 || cy < y0 || cy > y1) continue;
      const dx = Math.max(x0 + r - cx, 0, cx - (x1 - r));
      const dy = Math.max(y0 + r - cy, 0, cy - (y1 - r));
      if (dx * dx + dy * dy <= r * r + 0.0001) setPixel(pixels, size, px, py, color);
    }
  }
}

function drawIcon(size) {
  const pixels = Buffer.alloc(size * size * 4);

  fillRoundRect(pixels, size, 0, 0, 192, 192, 36, COLORS.background);
  fillRoundRect(pixels, size, 42, 48, 108, 100, 8, COLORS.frame);
  fillRoundRect(pixels, size, 52, 38, 24, 100, 4, COLORS.spineDark);
  fillRoundRect(pixels, size, 82, 42, 24, 96, 4, COLORS.spineMid);
  fillRoundRect(pixels, size, 112, 46, 24, 92, 4, COLORS.spineLight);

  // 书脊上的白色装饰线（与 icon.svg 的 path 坐标一致）
  fillRoundRect(pixels, size, 64, 82, 12, 3, 1.5, COLORS.line);
  fillRoundRect(pixels, size, 94, 82, 12, 3, 1.5, COLORS.line);
  fillRoundRect(pixels, size, 124, 82, 8, 3, 1.5, COLORS.line);
  fillRoundRect(pixels, size, 64, 96, 12, 3, 1.5, COLORS.line);
  fillRoundRect(pixels, size, 94, 96, 12, 3, 1.5, COLORS.line);
  fillRoundRect(pixels, size, 124, 96, 8, 3, 1.5, COLORS.line);
  fillRoundRect(pixels, size, 64, 110, 12, 3, 1.5, COLORS.line);
  fillRoundRect(pixels, size, 94, 110, 12, 3, 1.5, COLORS.line);

  return pixels;
}

fs.mkdirSync(OUT_DIR, { recursive: true });
for (const size of [192, 512]) {
  const file = path.join(OUT_DIR, `icon-${size}.png`);
  const png = encodePng(size, drawIcon(size));
  fs.writeFileSync(file, png);
  console.log(`wrote ${path.relative(ROOT, file)} (${size}x${size}, ${png.length} bytes)`);
}
