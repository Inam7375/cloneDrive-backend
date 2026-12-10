import { BadRequestException } from '@nestjs/common';

/**
 * Removes metadata a phone writes into photos (GPS position, device, time, comments), so a photo shown to someone
 * else can't reveal where it was taken. JPEG keeps only the EXIF orientation (so it isn't shown sideways), the
 * colour profile (APP2) and Adobe's colour marker (APP14). PNG drops its text, time and EXIF chunks.
 * Malformed files are refused rather than passed on.
 */
export function stripImageMetadata(file: Buffer, contentType: string): Buffer {
  if (contentType === 'image/jpeg') return stripJpeg(file);
  if (contentType === 'image/png') return stripPng(file);
  return file;
}

const bad = () => new BadRequestException('The image file is damaged');

function stripJpeg(file: Buffer): Buffer {
  const out: Buffer[] = [file.subarray(0, 2)]; // SOI
  let i = 2;
  while (true) {
    if (i + 4 > file.length || file[i] !== 0xff) throw bad();
    const marker = file[i + 1];
    if (marker === 0xda) {
      out.push(file.subarray(i)); // start of scan: image data to the end
      return Buffer.concat(out);
    }
    const end = i + 2 + file.readUInt16BE(i + 2);
    if (end > file.length) throw bad();
    const segment = file.subarray(i, end);
    if (marker === 0xe1) {
      const orientation = exifOrientation(segment.subarray(4));
      if (orientation > 1) out.push(orientationOnlyExif(orientation));
    } else if (!((marker >= 0xe3 && marker <= 0xef && marker !== 0xee) || marker === 0xfe)) {
      out.push(segment); // APP0, APP2 (ICC), APP14 (Adobe) and every non-metadata segment
    }
    i = end;
  }
}

/** Orientation (1-8) from an APP1 payload, or 0 if it isn't EXIF or has none. */
function exifOrientation(app1: Buffer): number {
  if (app1.length < 14 || app1.toString('latin1', 0, 6) !== 'Exif\0\0') return 0;
  const tiff = app1.subarray(6);
  const le = tiff.toString('latin1', 0, 2) === 'II';
  const u16 = (o: number) => (le ? tiff.readUInt16LE(o) : tiff.readUInt16BE(o));
  const u32 = (o: number) => (le ? tiff.readUInt32LE(o) : tiff.readUInt32BE(o));
  const ifd = u32(4);
  if (ifd + 2 > tiff.length) return 0;
  for (let n = u16(ifd), e = ifd + 2; n > 0 && e + 12 <= tiff.length; n--, e += 12) {
    if (u16(e) === 0x0112) {
      const v = u16(e + 8);
      return v >= 1 && v <= 8 ? v : 0;
    }
  }
  return 0;
}

/** A minimal big-endian EXIF block holding only the orientation tag. */
function orientationOnlyExif(orientation: number): Buffer {
  const tiff = Buffer.alloc(26);
  tiff.write('MM', 0, 'latin1');
  tiff.writeUInt16BE(42, 2);
  tiff.writeUInt32BE(8, 4); // IFD0 right after the header
  tiff.writeUInt16BE(1, 8); // one entry
  tiff.writeUInt16BE(0x0112, 10); // Orientation
  tiff.writeUInt16BE(3, 12); // SHORT
  tiff.writeUInt32BE(1, 14);
  tiff.writeUInt16BE(orientation, 18);
  // bytes 22-25: no next IFD (zero)
  const payload = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), tiff]);
  const head = Buffer.from([0xff, 0xe1, 0, 0]);
  head.writeUInt16BE(payload.length + 2, 2);
  return Buffer.concat([head, payload]);
}

const PNG_DROP = new Set(['tEXt', 'zTXt', 'iTXt', 'eXIf', 'tIME']);

function stripPng(file: Buffer): Buffer {
  const out: Buffer[] = [file.subarray(0, 8)]; // signature
  let i = 8;
  while (i < file.length) {
    if (i + 12 > file.length) throw bad();
    const end = i + 12 + file.readUInt32BE(i);
    if (end > file.length) throw bad();
    const type = file.toString('latin1', i + 4, i + 8);
    if (!PNG_DROP.has(type)) out.push(file.subarray(i, end));
    i = end;
    if (type === 'IEND') return Buffer.concat(out);
  }
  throw bad();
}
