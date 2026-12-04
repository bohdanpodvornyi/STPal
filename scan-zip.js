// ZIP32 with stored UTF-8 entries. Return a Blob without joining all buffers in JS.
const utf8 = new TextEncoder();
const crcTable = Uint32Array.from({ length: 256 }, (_, value) => {
  for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ (value & 1 ? 0xedb88320 : 0);
  return value;
});
function checksum(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 255];
  return (crc ^ 0xffffffff) >>> 0;
}
function header(size, fields16, fields32) {
  const view = new DataView(new ArrayBuffer(size));
  for (const [offset, value] of fields16) view.setUint16(offset, value, true);
  for (const [offset, value] of fields32) view.setUint32(offset, value, true);
  return view.buffer;
}
export class ScanZip {
  constructor() {
    this.parts = [];
    this.directory = [];
    this.offset = 0;
  }
  add(name, text) {
    const filename = utf8.encode(name), bytes = utf8.encode(text);
    const crc = checksum(bytes), size = bytes.length;
    const date = 33; // 1980-01-01, a valid DOS date
    const flags = 0x0800;
    if (filename.length > 65535 || this.offset + size + 30 + filename.length > 0xffffffff
      || this.directory.length / 2 >= 65535) throw new Error('The scan archive is too large for one ZIP.');
    this.parts.push(header(30, [[4, 20], [6, flags], [12, date], [26, filename.length]],
      [[0, 0x04034b50], [14, crc], [18, size], [22, size]]), filename, bytes);
    this.directory.push(header(46, [[4, 20], [6, 20], [8, flags], [14, date], [28, filename.length]],
      [[0, 0x02014b50], [16, crc], [20, size], [24, size], [42, this.offset]]), filename);
    this.offset += 30 + filename.length + size;
  }
  blob() {
    const length = this.directory.reduce((sum, part) => sum + part.byteLength, 0);
    const count = this.directory.length / 2;
    if (this.offset + length + 22 > 0xffffffff) throw new Error('The scan archive is too large for one ZIP.');
    return new Blob([...this.parts, ...this.directory, header(22, [[8, count], [10, count]],
      [[0, 0x06054b50], [12, length], [16, this.offset]])], {type:'application/zip'});
  }
}
