// 极简 PNG 解码（8 位、非隔行），输出 RGBA —— 只为把截图喂给二维码解码器。
// 不引 pngjs：它 22 个文件，而这里只需要「Chrome 截图那一种 PNG」。

import zlib from 'node:zlib';

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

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
 * @param {Buffer} buffer
 * @returns {{width:number, height:number, data:Uint8ClampedArray}}
 */
export function decodePng(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 8 || !buffer.subarray(0, 8).equals(SIGNATURE)) {
    throw new Error('不是 PNG 文件');
  }
  let off = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 8;
  let colorType = 6;
  let interlace = 0;
  const idat = [];

  while (off + 8 <= buffer.length) {
    const len = buffer.readUInt32BE(off);
    const type = buffer.toString('latin1', off + 4, off + 8);
    const dataStart = off + 8;
    const dataEnd = dataStart + len;
    if (dataEnd + 4 > buffer.length) throw new Error('PNG 数据被截断');
    const data = buffer.subarray(dataStart, dataEnd);

    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      interlace = data[12];
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    off = dataEnd + 4;                       // 跳过 CRC
  }

  if (!width || !height) throw new Error('PNG 缺少尺寸信息');
  if (bitDepth !== 8) throw new Error(`暂不支持 ${bitDepth} 位深的 PNG`);
  if (interlace !== 0) throw new Error('暂不支持隔行 PNG');

  const channels = colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 0 ? 1 : 0;
  if (!channels) throw new Error(`暂不支持的颜色类型：${colorType}`);

  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  const expected = height * (stride + 1);
  if (raw.length < expected) throw new Error('PNG 像素数据不完整');

  const pixels = Buffer.alloc(height * stride);
  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * (stride + 1)];
    const rowIn = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const rowOut = pixels.subarray(y * stride, (y + 1) * stride);
    const prev = y > 0 ? pixels.subarray((y - 1) * stride, y * stride) : null;

    for (let x = 0; x < stride; x += 1) {
      const a = x >= channels ? rowOut[x - channels] : 0;
      const b = prev ? prev[x] : 0;
      const c = prev && x >= channels ? prev[x - channels] : 0;
      const v = rowIn[x];
      switch (filter) {
        case 0: rowOut[x] = v; break;
        case 1: rowOut[x] = (v + a) & 0xff; break;
        case 2: rowOut[x] = (v + b) & 0xff; break;
        case 3: rowOut[x] = (v + ((a + b) >> 1)) & 0xff; break;
        case 4: rowOut[x] = (v + paeth(a, b, c)) & 0xff; break;
        default: throw new Error(`未知的 PNG 行过滤器：${filter}`);
      }
    }
  }

  const out = new Uint8ClampedArray(width * height * 4);
  for (let i = 0, p = 0, q = 0; i < width * height; i += 1, p += channels, q += 4) {
    if (channels === 4) {
      out[q] = pixels[p]; out[q + 1] = pixels[p + 1]; out[q + 2] = pixels[p + 2]; out[q + 3] = pixels[p + 3];
    } else if (channels === 3) {
      out[q] = pixels[p]; out[q + 1] = pixels[p + 1]; out[q + 2] = pixels[p + 2]; out[q + 3] = 255;
    } else {
      out[q] = pixels[p]; out[q + 1] = pixels[p]; out[q + 2] = pixels[p]; out[q + 3] = 255;
    }
  }
  return { width, height, data: out };
}
