'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { concat, i32, inspect, readLayout } = require('./upgrade-reload.cjs');
const { write } = require('./upgrade-cheat-persistence.cjs');

const font = 'CPPFPS/Content/UI/Font/RajdhaniFont';
const intel = 'CPPFPS/Content/Localization/Patch03_Intel/zh-Hans/Patch03_Intel.locres';
const original = '我我姑且相信';
const corrected = original.slice(1);

// The confirmation popup and the database use the same composite font. Its
// Chinese typefaces contain these glyphs, but the final ranges have reversed
// bounds. Match the complete range followed by its culture tag. Traditional
// Chinese already covers U+FE30 through U+FF19 in a preceding range.
function fontRange(names, culture, lower, upper) {
  const name = label => {
    const index = names.indexOf(label);
    assert(index >= 0, label);
    return index;
  };
  const noGuid = Buffer.alloc(1);
  const bound = (kind, value) => concat(
    i32(name(kind), 0, name('StructProperty'), 0, 78, 0, name('Int32RangeBound'), 0), Buffer.alloc(17),
    i32(name('Type'), 0, name('ByteProperty'), 0, 8, 0, name('ERangeBoundTypes'), 0), noGuid,
    i32(name('ERangeBoundTypes::Inclusive'), 0, name('Value'), 0, name('IntProperty'), 0, 4, 0), noGuid,
    i32(value, name('None'), 0));
  return concat(bound('LowerBound', lower), bound('UpperBound', upper),
    i32(name('None'), 0, name('Cultures'), 0, name('StrProperty'), 0, 12, 0), noGuid, i32(8), Buffer.from(culture + '\0', 'ascii'));
}

function readFont(root) {
  const file = path.join(root, font);
  const meta = JSON.parse(inspect(file, '^RajdhaniFont$', '--meta'));
  const head = fs.readFileSync(file + '.uasset');
  const body = fs.readFileSync(file + '.uexp');
  readLayout(head, body, meta);
  assert.equal(meta.ExportCount, 1);
  for (const weight of ['Bold', 'Light', 'Medium', 'Regular']) assert(meta.Imports.includes('NotoSansSC-' + weight));
  const ranges = [['zh-Hans', 0xff0c, 0xff01], ['zh-Hant', 0xff1b, 0xff1a]].map(([culture, original, first]) => ({
    stock: fontRange(meta.Names, culture, original, 0),
    fixed: fontRange(meta.Names, culture, first, 0xff5e),
  }));
  return { body, ranges };
}

// UE4 optimized localization resources reference a trailing table by index.
// Keep the namespace, source hashes, keys, table offset and reference counts.
function strings(data) {
  assert.equal(data.subarray(0, 17).toString('hex'), '0e147475674a03fc4a15909dc3377f1b03');
  let pos = Number(data.readBigInt64LE(17));
  const int = () => { const value = data.readInt32LE(pos); pos += 4; return value; };
  const count = int();
  assert.equal(count, 18);
  const records = Array.from({ length: count }, () => {
    const offset = pos;
    const length = int();
    const end = pos + Math.abs(length) * (length < 0 ? 2 : 1);
    const value = data.toString(length < 0 ? 'utf16le' : 'latin1', pos, end);
    assert(!length || value.endsWith('\0'));
    pos = end;
    const refs = int();
    return { offset, end, length, value, refs };
  });
  assert.equal(pos, data.length);
  return records;
}

function fixIntel(data) {
  const records = strings(data);
  const matches = records.filter(s => s.value.includes(original));
  assert.equal(matches.length, 1);
  const line = matches[0];
  assert(line.length < 0 && line.refs === 1 && line.value.indexOf(original) === line.value.lastIndexOf(original));
  const value = line.value.replace(original, corrected);
  const output = concat(data.subarray(0, line.offset), i32(-value.length),
    Buffer.from(value, 'utf16le'), data.subarray(line.end));
  const after = strings(output);
  for (const [i, before] of records.entries()) {
    assert.equal(after[i].refs, before.refs);
    assert.equal(after[i].value, before === line ? value : before.value);
  }
  assert.equal(output.length, data.length - 2);
  return output;
}

function applyZhText(stock, entries, scratch) {
  for (const file of [font + '.uasset', font + '.uexp', intel]) assert(!entries.has(file), file);
  for (const ext of ['.uasset', '.uexp']) write(scratch, font + ext, stock.get(font + ext));
  const { body, ranges } = readFont(scratch);
  for (const { stock: before, fixed } of ranges) {
    const start = body.indexOf(before);
    assert(start >= 0 && start === body.lastIndexOf(before));
    assert.equal(before.length, fixed.length);
    fixed.copy(body, start);
  }
  entries.set(font + '.uasset', stock.get(font + '.uasset'));
  entries.set(font + '.uexp', body);
  entries.set(intel, fixIntel(stock.get(intel)));
}

function verifyZhText(tree) {
  const { body, ranges } = readFont(tree);
  for (const { stock, fixed } of ranges) {
    assert(!body.includes(stock));
    assert(body.indexOf(fixed) >= 0 && body.indexOf(fixed) === body.lastIndexOf(fixed));
  }
  const records = strings(fs.readFileSync(path.join(tree, intel)));
  assert(!records.some(s => s.value.includes(original)));
  assert.equal(records.filter(s => s.value.includes(corrected)).length, 1);
}

module.exports = { applyZhText, verifyZhText };
