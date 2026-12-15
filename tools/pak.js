'use strict';

const fs = require('node:fs');
const { createHash } = require('node:crypto');
const zlib = require('node:zlib');
const assert = require('node:assert/strict');

const MAGIC = 0x5a6f12e1;
const sha1 = (bytes) => createHash('sha1').update(bytes).digest();
const u32 = (value) => {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32LE(value);
  return bytes;
};
const u64 = (value) => {
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64LE(BigInt(value));
  return bytes;
};
const string = (value) => {
  const bytes = Buffer.from(value + '\0', 'utf8');
  return Buffer.concat([u32(bytes.length), bytes]);
};

class Reader {
  constructor(data, pos = 0) {
    this.data = data;
    this.pos = pos;
  }
  bytes(size) {
    assert(size >= 0 && this.pos + size <= this.data.length, 'Read outside buffer');
    const data = this.data.subarray(this.pos, this.pos + size);
    this.pos += size;
    return data;
  }
  u8() { return this.bytes(1)[0]; }
  i32() { return this.bytes(4).readInt32LE(); }
  u32() { return this.bytes(4).readUInt32LE(); }
  u64() {
    const value = Number(this.bytes(8).readBigUInt64LE());
    assert(Number.isSafeInteger(value));
    return value;
  }
  string() {
    const size = this.i32();
    const utf16 = size < 0;
    const bytes = this.bytes(utf16 ? -2 * size : size);
    return bytes.toString(utf16 ? 'utf16le' : 'utf8').replace(/\0$/, '');
  }
}

function readEntry(reader) {
  const offset = reader.u64();
  const size = reader.u64();
  const unpacked = reader.u64();
  const method = reader.u32();
  const hash = reader.bytes(20);
  const blocks = [];
  if (method) {
    const count = reader.u32();
    for (let i = 0; i < count; i++) blocks.push([reader.u64(), reader.u64()]);
  }
  const flags = reader.u8();
  const blockSize = reader.u32();
  return { offset, size, unpacked, method, hash, blocks, flags, blockSize };
}

function normalize(name) {
  return name.replace(/^(?:\.\.\/)+/, '').replace(/^\/+/, '');
}

class Pak {
  constructor(filename) {
    this.fd = fs.openSync(filename, 'r');
    this.length = fs.fstatSync(this.fd).size;
    this.entries = new Map();
    try {
      const tail = this.read(Math.max(0, this.length - 221), Math.min(this.length, 221));
      const modern = tail.length === 221 && tail.readUInt32LE(17) === MAGIC;
      const footer = new Reader(tail, modern ? 17 : tail.length - 44);
      assert.equal(footer.u32(), MAGIC, 'Invalid pak footer');
      this.version = footer.u32();
      assert(this.version === 3 || this.version === 11, 'Unsupported pak version');
      if (modern) assert.equal(tail[16], 0, 'Encrypted pak index');
      const indexOffset = footer.u64();
      const indexSize = footer.u64();
      const indexHash = footer.bytes(20);
      this.codecs = modern
        ? Array.from({length: 5}, () => footer.bytes(32).toString('ascii').replace(/\0.*$/, ''))
        : ['Zlib', 'Gzip'];
      const index = this.read(indexOffset, indexSize);
      assert(sha1(index).equals(indexHash), 'Pak index SHA-1 mismatch');
      const reader = new Reader(index);
      this.mount = reader.string();
      const count = reader.u32();
      if (this.version === 3) {
        for (let i = 0; i < count; i++) {
          const name = normalize(this.mount + reader.string());
          this.entries.set(name, readEntry(reader));
        }
        assert.equal(reader.pos, index.length);
        return;
      }
      reader.u64(); // Path hash seed.
      if (reader.u32()) reader.bytes(36); // Path hash index descriptor.
      assert.equal(reader.u32(), 1, 'Missing full directory index');
      const dirOffset = reader.u64();
      const dirSize = reader.u64();
      const dirHash = reader.bytes(20);
      const encoded = reader.bytes(reader.u32());
      const nonEncoded = Array.from({length: reader.u32()}, () => readEntry(reader));
      const dir = this.read(dirOffset, dirSize);
      assert(sha1(dir).equals(dirHash), 'Pak directory SHA-1 mismatch');
      const directory = new Reader(dir);
      const directories = directory.u32();
      for (let i = 0; i < directories; i++) {
        const folder = directory.string();
        const files = directory.u32();
        for (let j = 0; j < files; j++) {
          const file = directory.string();
          const location = directory.i32();
          if (location === -2147483648) continue;
          let offset;
          if (location < 0) {
            offset = nonEncoded[-location - 1].offset;
          } else {
            const compact = new Reader(encoded, location);
            const bits = compact.u32();
            if ((bits & 63) === 63) compact.u32();
            offset = bits >>> 31 ? compact.u32() : compact.u64();
          }
          this.entries.set(normalize(this.mount + folder + file), { offset });
        }
      }
      assert.equal(directory.pos, dir.length);
      assert.equal(this.entries.size, count);
    } catch (error) {
      this.close();
      throw error;
    }
  }

  read(offset, size) {
    assert(offset >= 0 && size >= 0 && offset + size <= this.length);
    const data = Buffer.alloc(size);
    assert.equal(fs.readSync(this.fd, data, 0, size, offset), size);
    return data;
  }

  get(name, verify = true) {
    const item = this.entries.get(name);
    assert(item, 'Missing entry: ' + name);
    const head = this.read(item.offset, 53);
    const method = head.readUInt32LE(24);
    const blocks = method ? head.readUInt32LE(48) : 0;
    const size = method ? 57 + 16 * blocks : 53;
    const entry = readEntry(new Reader(method ? this.read(item.offset, size) : head));
    assert.equal(entry.flags, 0, 'Encrypted/deleted entry: ' + name);
    const stored = this.read(item.offset + size, entry.size);
    if (verify) {
      assert(sha1(stored).equals(entry.hash), 'Pak entry SHA-1 mismatch: ' + name);
    }
    if (!entry.method) {
      assert.equal(entry.unpacked, stored.length);
      return stored;
    }
    const codec = this.codecs[entry.method - 1];
    assert(['Zlib', 'Gzip'].includes(codec), 'Unsupported compression: ' + codec);
    const blockOffset = this.version >= 5 ? item.offset : 0;
    const decode = codec === 'Zlib' ? zlib.inflateSync : zlib.gunzipSync;
    const decoded = Buffer.concat(entry.blocks.map(([start, end]) => {
      return decode(this.read(blockOffset + start, end - start));
    }));
    assert.equal(decoded.length, entry.unpacked);
    return decoded;
  }

  close() {
    fs.closeSync(this.fd);
  }
}

function packV3(filename, entries) {
  const sorted = [...entries].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  assert(sorted.length > 0 && new Set(sorted.map(([name]) => name)).size === sorted.length);
  const file = [];
  const index = [string('../../../'), u32(sorted.length)];
  let offset = 0;
  for (const [name, bytes] of sorted) {
    assert(/^CPPFPS\/Content\//.test(name) && !name.split('/').includes('..'));
    assert(Buffer.isBuffer(bytes));
    const fields = Buffer.concat([u64(bytes.length), u64(bytes.length), u32(0), sha1(bytes), Buffer.alloc(5)]);
    index.push(string(name), u64(offset), fields);
    file.push(u64(0), fields, bytes);
    offset += 8 + fields.length + bytes.length;
  }
  const directory = Buffer.concat(index);
  const footer = Buffer.concat([u32(MAGIC), u32(3), u64(offset), u64(directory.length), sha1(directory)]);
  fs.writeFileSync(filename, Buffer.concat([...file, directory, footer]));
}

module.exports = { Pak, Reader, packV3 };
