/**
 * 缩略图生成 —— 零外部依赖，纯 Node 实现。
 *
 * 为什么不用 sharp / jimp：官方市场的连接器都是 npm 单包分发，
 * 多一个原生依赖就多一份「在别人机器上装不上」的风险。
 * Node 内置 zlib 足够解/编 PNG，于是只支持 PNG 的真缩略图，
 * 其余格式退回「原图交给浏览器缩放」或占位图。
 *
 * 为什么必须有真缩略图：
 *   成果台列表如果永远显示占位图标，用户看到的就是一列一模一样的灰块，
 *   分不清哪件是哪件 —— 这正是「成果台看起来只显示一部分」的观感来源之一。
 */

import zlib from 'node:zlib';
import fs from 'node:fs';
import path from 'node:path';

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/* --------------------------------------------------------------- PNG 解码 */

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/**
 * 解 PNG → { width, height, data(RGBA) }。
 * 只支持 8 位深的非隔行格式；其它一律返回 null（调用方退回原图）。
 */
export function decodePng(buf) {
  if (buf.length < 8 || !buf.subarray(0, 8).equals(PNG_SIG)) return null;

  let off = 8;
  let ihdr = null;
  const idat = [];
  let palette = null;
  let trns = null;

  while (off + 8 <= buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString('ascii', off + 4, off + 8);
    const dataStart = off + 8;
    const dataEnd = dataStart + len;
    if (dataEnd > buf.length) break;

    if (type === 'IHDR') {
      ihdr = {
        width: buf.readUInt32BE(dataStart),
        height: buf.readUInt32BE(dataStart + 4),
        bitDepth: buf[dataStart + 8],
        colorType: buf[dataStart + 9],
        interlace: buf[dataStart + 12],
      };
    } else if (type === 'IDAT') {
      idat.push(buf.subarray(dataStart, dataEnd));
    } else if (type === 'PLTE') {
      palette = buf.subarray(dataStart, dataEnd);
    } else if (type === 'tRNS') {
      trns = buf.subarray(dataStart, dataEnd);
    } else if (type === 'IEND') {
      break;
    }
    off = dataEnd + 4; // 跳过 CRC
  }

  if (!ihdr) return null;
  if (ihdr.bitDepth !== 8) return null;
  if (ihdr.interlace !== 0) return null;
  if (![0, 2, 3, 4, 6].includes(ihdr.colorType)) return null;
  if (!idat.length) return null;

  const { width, height, colorType } = ihdr;
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colorType];
  const bpp = channels;
  const stride = width * bpp;

  let raw;
  try {
    raw = zlib.inflateSync(Buffer.concat(idat));
  } catch {
    return null;
  }
  if (raw.length < (stride + 1) * height) return null;

  // 逐行反滤波
  const pixels = Buffer.alloc(stride * height);
  let prev = Buffer.alloc(stride);
  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * (stride + 1)];
    const line = raw.subarray(y * (stride + 1) + 1, y * (stride + 1) + 1 + stride);
    const out = pixels.subarray(y * stride, (y + 1) * stride);
    for (let x = 0; x < stride; x += 1) {
      const a = x >= bpp ? out[x - bpp] : 0;
      const b = prev[x];
      const c = x >= bpp ? prev[x - bpp] : 0;
      let v = line[x];
      switch (filter) {
        case 0: break;
        case 1: v = (v + a) & 0xff; break;
        case 2: v = (v + b) & 0xff; break;
        case 3: v = (v + ((a + b) >> 1)) & 0xff; break;
        case 4: v = (v + paeth(a, b, c)) & 0xff; break;
        default: return null; // 未知滤镜
      }
      out[x] = v;
    }
    prev = out;
  }

  // 统一转成 RGBA
  const rgba = Buffer.alloc(width * height * 4);
  for (let i = 0; i < width * height; i += 1) {
    const s = i * bpp;
    const d = i * 4;
    if (colorType === 0) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = pixels[s];
      rgba[d + 3] = 255;
    } else if (colorType === 2) {
      rgba[d] = pixels[s]; rgba[d + 1] = pixels[s + 1]; rgba[d + 2] = pixels[s + 2];
      rgba[d + 3] = 255;
    } else if (colorType === 3) {
      const idx = pixels[s];
      if (!palette || (idx + 1) * 3 > palette.length) return null;
      rgba[d] = palette[idx * 3]; rgba[d + 1] = palette[idx * 3 + 1]; rgba[d + 2] = palette[idx * 3 + 2];
      rgba[d + 3] = trns && idx < trns.length ? trns[idx] : 255;
    } else if (colorType === 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = pixels[s];
      rgba[d + 3] = pixels[s + 1];
    } else {
      rgba[d] = pixels[s]; rgba[d + 1] = pixels[s + 1]; rgba[d + 2] = pixels[s + 2];
      rgba[d + 3] = pixels[s + 3];
    }
  }
  return { width, height, data: rgba };
}

/* --------------------------------------------------------------- PNG 编码 */

function crc32(buf) {
  let c = ~0;
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i];
    for (let k = 0; k < 8; k += 1) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return ~c >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const typeBuf = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])));
  return Buffer.concat([len, typeBuf, data, crc]);
}

/** RGBA 像素 → PNG 字节。 */
export function encodePng(width, height, rgba) {
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * (stride + 1)] = 0; // filter: None
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;   // bit depth
  ihdr[9] = 6;   // color type: RGBA
  return Buffer.concat([
    PNG_SIG,
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 6 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/* --------------------------------------------------------------- 缩放 */

export function resize(img, targetW, targetH) {
  const out = Buffer.alloc(targetW * targetH * 4);
  // 盒式滤波（降采样平均），比最近邻明显干净
  const xRatio = img.width / targetW;
  const yRatio = img.height / targetH;
  for (let y = 0; y < targetH; y += 1) {
    const y0 = Math.floor(y * yRatio);
    const y1 = Math.min(img.height, Math.max(y0 + 1, Math.ceil((y + 1) * yRatio)));
    for (let x = 0; x < targetW; x += 1) {
      const x0 = Math.floor(x * xRatio);
      const x1 = Math.min(img.width, Math.max(x0 + 1, Math.ceil((x + 1) * xRatio)));
      let r = 0, g = 0, b = 0, a = 0, n = 0;
      for (let sy = y0; sy < y1; sy += 1) {
        for (let sx = x0; sx < x1; sx += 1) {
          const i = (sy * img.width + sx) * 4;
          const alpha = img.data[i + 3] / 255;
          r += img.data[i] * alpha;
          g += img.data[i + 1] * alpha;
          b += img.data[i + 2] * alpha;
          a += img.data[i + 3];
          n += 1;
        }
      }
      const d = (y * targetW + x) * 4;
      if (n === 0) { out[d + 3] = 0; continue; }
      const meanAlpha = a / n;
      if (meanAlpha > 0) {
        out[d] = Math.round(r / n / (meanAlpha / 255));
        out[d + 1] = Math.round(g / n / (meanAlpha / 255));
        out[d + 2] = Math.round(b / n / (meanAlpha / 255));
      }
      out[d + 3] = Math.round(meanAlpha);
    }
  }
  return { width: targetW, height: targetH, data: out };
}

/* --------------------------------------------------------------- 入口 */

const KIND_GLYPH = {
  page: '🌐', image: '🖼', video: '🎬', drawing: '📐', model3d: '🧊', doc: '📄',
};

/** 占位 SVG：给暂时没有真缩略图的类型用。 */
export function placeholderSvg(kind, label = '') {
  const glyph = KIND_GLYPH[kind] || '📄';
  const text = String(label || '').replace(/[<>&"]/g, '').slice(0, 28);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="160" height="160" viewBox="0 0 160 160">
<rect width="160" height="160" fill="#eef0f4"/>
<text x="80" y="72" font-size="52" text-anchor="middle">${glyph}</text>
${text ? `<text x="80" y="118" font-size="13" text-anchor="middle" fill="#7b828d" font-family="sans-serif">${text}</text>` : ''}
</svg>`;
}

/**
 * 给一件成果生成缩略图，返回 { path, mime } 或 null（表示用不了真缩略图）。
 * 结果落盘缓存，重复访问不再重复解码。
 */
export function makeThumb({ art, thumbsDir, maxSize = 160 }) {
  const outPath = path.join(thumbsDir, `${art.id}.png`);
  if (fs.existsSync(outPath)) return { path: outPath, mime: 'image/png' };

  if (!art.stored_path || !fs.existsSync(art.stored_path)) return null;
  const ext = path.extname(art.stored_path || '').toLowerCase();

  // SVG 直接当缩略图用：浏览器自己会缩。
  if (ext === '.svg') {
    return { path: art.stored_path, mime: 'image/svg+xml' };
  }

  // PNG 走纯 JS 解码 → 缩放 → 重编码。
  if (ext === '.png') {
    try {
      const raw = fs.readFileSync(art.stored_path);
      const img = decodePng(raw);
      if (img) {
        const scale = Math.min(1, maxSize / Math.max(img.width, img.height));
        const tw = Math.max(1, Math.round(img.width * scale));
        const th = Math.max(1, Math.round(img.height * scale));
        const small = scale < 1 ? resize(img, tw, th) : img;
        const png = encodePng(small.width, small.height, small.data);
        fs.mkdirSync(thumbsDir, { recursive: true });
        fs.writeFileSync(outPath, png);
        return { path: outPath, mime: 'image/png' };
      }
    } catch {
      // 解不动就退回原图
    }
  }
  return null;
}
