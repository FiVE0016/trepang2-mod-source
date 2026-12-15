'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { crc32 } = require('node:zlib');
const { concat, i32 } = require('./upgrade-reload.cjs');
const { localizedStrings, namespace } = require('./cheat-strings.cjs');

const cultures = ['en', 'zh-Hans', 'zh-Hant'];
const resource = culture => `CPPFPS/Content/Localization/UI_Cheats/${culture}/UI_Cheats.locres`;
const magic = '0e147475674a03fc4a15909dc3377f1b03';
const u32 = n => i32(n | 0);
const string = (value, wide = false) => {
  assert(!value.includes('\0'));
  if (!wide) assert(/^[\x20-\x7e]+$/.test(value));
  return concat(i32((value.length + 1) * (wide ? -1 : 1)),
    Buffer.from(value + '\0', wide ? 'utf16le' : 'ascii'));
};

// FText history type Base. The serialized English source must be identical
// to the string used for the locres source hash, including line endings.
const textFields = (key, value) => concat(string(namespace), string(key), string(value, true));
const baseText = (key, value) => concat(i32(0), Buffer.from([0]), textFields(key, value));

function sourceHash(text) {
  // FCrc::StrCrc32 processes each TCHAR as four little-endian bytes.
  const bytes = Buffer.alloc(text.length * 4);
  for (let i = 0; i < text.length; i++) bytes.writeUInt16LE(text.charCodeAt(i), i * 4);
  return crc32(bytes);
}

// UE4.27 Optimized_CityHash64_UTF16 FTextKey. Both the stock GUIDs and
// our private namespace/keys are 17..64 bytes long when encoded as UTF-16LE.
const mask = (1n << 64n) - 1n;
const u = n => n & mask;
const rot = (x, n) => (u(x) >> n) | u(x << (64n - n));
const shift = x => u(x) ^ (u(x) >> 47n);
const swap = x => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(u(x));
  return b.readBigUInt64BE();
};
function keyHash(name) {
  if (!name) return 0;
  const bytes = Buffer.from(name, 'utf16le');
  const n = bytes.length, read = i => bytes.readBigUInt64LE(i);
  assert(n > 16 && n <= 64, name);
  const k1 = 0xb492b66fbe98f273n, k2 = 0x9ae16a3b2f90404fn;
  const m = k2 + BigInt(n * 2);
  let hash;
  if (n <= 32) {
    const a = read(0) * k1, b = read(8), c = read(n - 8) * m, d = read(n - 16) * k2;
    const x = u(rot(a + b, 43n) + rot(c, 30n) + d);
    const y = u(a + rot(b + k2, 18n) + c);
    hash = u(shift((y ^ shift((x ^ y) * m)) * m) * m);
  } else {
    const a = read(0) * k2, b = read(8), c = read(n - 24), d = read(n - 32);
    const e = read(16) * k2, f = read(24) * 9n, g = read(n - 8), h = read(n - 16) * m;
    const v = u(rot(a + g, 43n) + (rot(b, 30n) + c) * 9n);
    const w = u(((a + g) ^ d) + f + 1n);
    const x = rot(e + f, 42n) + c;
    const y = (swap((w + swap((v + w) * m) + h) * m) + g) * m;
    const z = e + f + c;
    hash = u(shift((z + swap((x + z) * m + y) + b) * m + d + h) * m + x);
  }
  return (Number(hash & 0xffffffffn) + 23 * Number(hash >> 32n)) >>> 0;
}

function parse(data) {
  assert.equal(data.subarray(0, 17).toString('hex'), magic);
  const offset = Number(data.readBigInt64LE(17));
  let pos = 25;
  const uint = () => { const i = data.readUInt32LE(pos); pos += 4; return i; };
  const readString = () => {
    const length = uint() | 0, at = pos;
    if (!length) return '';
    pos += length < 0 ? -2 * length : length;
    assert(pos <= data.length);
    const raw = data.toString(length < 0 ? 'utf16le' : 'latin1', at, pos);
    assert.equal(raw.at(-1), '\0');
    return raw.slice(0, -1);
  };
  const textKey = () => {
    const hash = uint(), name = readString();
    assert.equal(hash, keyHash(name), name);
    return name;
  };
  const count = uint(), nspaces = uint(), spaces = new Map(), keys = [];
  for (let i = 0; i < nspaces; i++) {
    const ns = textKey(), n = uint(), group = new Map();
    assert(!spaces.has(ns));
    spaces.set(ns, group);
    for (let j = 0; j < n; j++) {
      const key = textKey(), row = { source: uint(), index: uint() };
      assert(!group.has(key));
      group.set(key, row);
      keys.push(row);
    }
  }
  assert.equal(pos, offset);
  assert.equal(count, keys.length);
  const strings = Array.from({ length: uint() }, () => ({ value: readString(), refs: uint() }));
  assert.equal(pos, data.length);
  for (const row of keys) {
    row.text = strings[row.index].value;
    strings[row.index].refs--;
  }
  assert(strings.every(s => s.refs === 0));
  return { spaces, count, offset, stringCount: strings.length };
}

function applyLocalization(stock, entries, settings) {
  const source = localizedStrings(settings, 'en');
  const key = name => concat(u32(keyHash(name)), string(name));
  for (const culture of cultures) {
    const file = resource(culture);
    assert(!entries.has(file), file);
    const data = stock.get(file);
    const { spaces, count, offset, stringCount } = parse(data);
    assert(spaces.size === 1 && spaces.has(''));
    if (culture === 'en') {
      for (const row of spaces.get('').values()) assert.equal(row.source, sourceHash(row.text));
    }
    const names = [key(namespace), i32(source.size)], values = [];
    for (const [id, text] of localizedStrings(settings, culture)) {
      names.push(key(id), u32(sourceHash(source.get(id))), i32(stringCount + values.length));
      values.push(concat(string(text, true), i32(1)));
    }
    // Keep every original key, string, index and reference count. The stock
    // UI_Cheats target is loaded on language changes and on fresh starts.
    const extra = concat(...names);
    const header = Buffer.from(data.subarray(0, 33));
    header.writeBigInt64LE(BigInt(offset + extra.length), 17);
    header.writeInt32LE(count + source.size, 25);
    header.writeInt32LE(spaces.size + 1, 29);
    entries.set(file, concat(header, data.subarray(33, offset), extra,
      i32(stringCount + values.length), data.subarray(offset + 4), ...values));
  }
}

function verifyLocalization(tree, settings) {
  const source = localizedStrings(settings, 'en');
  for (const culture of cultures) {
    const { spaces } = parse(fs.readFileSync(path.join(tree, resource(culture))));
    assert(spaces.size === 2 && spaces.has(''));
    const group = spaces.get(namespace);
    assert.equal(group.size, source.size);
    for (const [key, text] of localizedStrings(settings, culture)) {
      const row = group.get(key);
      assert.equal(row.source, sourceHash(source.get(key)));
      assert.equal(row.text, text);
      assert(!text.includes('\uFFFD'));
    }
  }
}

module.exports = { applyLocalization, verifyLocalization, baseText, textFields };
