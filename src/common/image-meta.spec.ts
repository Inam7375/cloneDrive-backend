import { describe, expect, it } from 'vitest';
import { stripImageMetadata } from './image-meta.js';

const seg = (marker: number, payload: Buffer) => {
  const head = Buffer.from([0xff, marker, 0, 0]);
  head.writeUInt16BE(payload.length + 2, 2);
  return Buffer.concat([head, payload]);
};

/** Little-endian EXIF with GPS-ish junk and orientation 6 as the second IFD0 entry. */
function exif(orientation: number) {
  const tiff = Buffer.alloc(8 + 2 + 24 + 4 + 20);
  tiff.write('II', 0, 'latin1');
  tiff.writeUInt16LE(42, 2);
  tiff.writeUInt32LE(8, 4);
  tiff.writeUInt16LE(2, 8);
  tiff.writeUInt16LE(0x8825, 10); // GPS IFD pointer
  tiff.writeUInt16LE(4, 12);
  tiff.writeUInt32LE(1, 14);
  tiff.writeUInt32LE(38, 18);
  tiff.writeUInt16LE(0x0112, 22);
  tiff.writeUInt16LE(3, 24);
  tiff.writeUInt32LE(1, 26);
  tiff.writeUInt16LE(orientation, 30);
  tiff.write('GPS 33.6844N 73.0479E', 38, 'latin1');
  return Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), tiff]);
}

const jfif = seg(0xe0, Buffer.from('JFIF\0\x01\x01\0\0\x01\0\x01\0\0', 'latin1'));
const scan = Buffer.from([0xff, 0xda, 0, 2, 1, 2, 3, 0xff, 0xd9]);
const jpeg = (...segments: Buffer[]) => Buffer.concat([Buffer.from([0xff, 0xd8]), ...segments, scan]);

describe('stripImageMetadata', () => {
  it('JPEG: drops EXIF/XMP/comments, keeps orientation, JFIF and the image data', () => {
    const xmp = seg(0xe1, Buffer.from('http://ns.adobe.com/xap/1.0/\0<x:location/>', 'latin1'));
    const comment = seg(0xfe, Buffer.from('taken at home', 'latin1'));
    const out = stripImageMetadata(jpeg(jfif, seg(0xe1, exif(6)), xmp, comment), 'image/jpeg');
    const text = out.toString('latin1');
    expect(text).not.toContain('GPS');
    expect(text).not.toContain('location');
    expect(text).not.toContain('home');
    expect(text).toContain('JFIF');
    expect(out.subarray(out.length - scan.length)).toEqual(scan);
    // the rebuilt EXIF holds orientation 6 (big-endian SHORT at TIFF offset 18)
    const at = out.indexOf('Exif\0\0', 0, 'latin1');
    expect(at).toBeGreaterThan(0);
    expect(out.readUInt16BE(at + 6 + 18)).toBe(6);
  });

  it('JPEG: no EXIF block at all when orientation is normal', () => {
    const out = stripImageMetadata(jpeg(jfif, seg(0xe1, exif(1))), 'image/jpeg');
    expect(out.indexOf('Exif', 0, 'latin1')).toBe(-1);
  });

  it('PNG: drops text and EXIF chunks, keeps the rest', () => {
    const chunk = (type: string, data: string) => {
      const b = Buffer.alloc(12 + data.length);
      b.writeUInt32BE(data.length, 0);
      b.write(type, 4, 'latin1');
      b.write(data, 8, 'latin1');
      return b;
    };
    const png = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      chunk('IHDR', 'x'.repeat(13)),
      chunk('tEXt', 'Location\0Rawalpindi'),
      chunk('eXIf', 'gps'),
      chunk('IDAT', 'pixels'),
      chunk('IEND', ''),
    ]);
    const text = stripImageMetadata(png, 'image/png').toString('latin1');
    expect(text).not.toContain('Rawalpindi');
    expect(text).not.toContain('eXIf');
    expect(text).toContain('IHDR');
    expect(text).toContain('pixels');
    expect(text).toContain('IEND');
  });

  it('refuses truncated files', () => {
    expect(() => stripImageMetadata(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x40]), 'image/jpeg')).toThrow();
    expect(() => stripImageMetadata(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]), 'image/png')).toThrow();
  });
});
