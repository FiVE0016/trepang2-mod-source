'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { inspect, i32, concat, nameBytes, readLayout, patchSlices } = require('../upgrade-reload.cjs');

const directory = 'CPPFPS/Content/Weapon/Shotgun/Animations';
const montagePaths = [
  'amt_shotgun_spas_fire_01',
  'amt_shotgun_spas_fire_02',
  'amt_shotgun_spas_fire_03',
  'amt_shotgun_spas_fire_OneHanded',
  'Weapon/amt_weapon_spas12_recoil',
  'Weapon/amt_weapon_spas12_pump_oneHanded',
].map(name => directory + '/' + name);

function stage(file, head, body) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file + '.uasset', head);
  fs.writeFileSync(file + '.uexp', body);
}

function montageProperties(file, name) {
  const report = inspect(file, '^' + name + '$', '--properties');
  assert(report.includes('AnimMontage ' + name) || report.includes('AnimSequence ' + name), report);
  return report.split(/\r?\n/).filter(line => line.startsWith('  '));
}

function rateIn(properties) {
  const entry = properties.find(line => line.startsWith('  RateScale: '));
  return entry ? Number(entry.match(/^  RateScale: (\S+) \(FloatProperty\)$/)[1]) : 1;
}

function findFloat(exportData, names, name) {
  const type = names.indexOf('FloatProperty');
  const index = names.indexOf(name);
  assert(type >= 0);
  if (index < 0) return -1;
  const tag = concat(i32(index, 0, type, 0, 4, 0), Buffer.from([0]));
  const start = exportData.indexOf(tag);
  if (start >= 0) assert.equal(exportData.indexOf(tag, start + 1), -1);
  return start < 0 ? -1 : start + tag.length;
}

function scaleRate(head, body, meta, name, rate, baseRate) {
  const layout = readLayout(head, body, meta);
  const montage = layout.exports.find(entry => meta.Names[entry.record.readInt32LE(16)] === name);
  assert(montage, name);
  const data = body.subarray(montage.offset, montage.offset + montage.size);
  const oldRateAt = findFloat(data, meta.Names, 'RateScale');
  if (oldRateAt >= 0) {
    assert.equal(data.readFloatLE(oldRateAt), Math.fround(baseRate));
    const patched = Buffer.from(body);
    patched.writeFloatLE(rate, montage.offset + oldRateAt);
    return [head, patched];
  }
  assert.equal(baseRate, 1);

  const oldNameIndex = meta.Names.indexOf('RateScale');
  const nameIndex = oldNameIndex < 0 ? meta.Names.length : oldNameIndex;
  const nameBlock = oldNameIndex < 0 ? nameBytes('RateScale') : Buffer.alloc(0);
  const floatTypeIndex = meta.Names.indexOf('FloatProperty');
  const lengthAt = findFloat(data, meta.Names, 'SequenceLength');
  assert(lengthAt >= 0);
  const rateTag = concat(i32(nameIndex, 0, floatTypeIndex, 0, 4, 0), Buffer.alloc(5));
  rateTag.writeFloatLE(rate, rateTag.length - 4);
  const insertAt = montage.offset + lengthAt + 4;
  const patchedBody = patchSlices(body, [{ start: insertAt, end: insertAt, bytes: rateTag }]);

  const summary = Buffer.from(head.subarray(0, layout.nameStart));
  const nameCount = meta.Names.length + Number(oldNameIndex < 0);
  const newHeaderSize = head.length + nameBlock.length;
  summary.writeInt32LE(newHeaderSize, 24);
  summary.writeInt32LE(nameCount, 41);
  summary.writeInt32LE(nameCount, 117);
  for (const offset of [61, 69, 73, 165, 189]) {
    summary.writeInt32LE(summary.readInt32LE(offset) + nameBlock.length, offset);
  }
  summary.writeBigInt64LE(BigInt(newHeaderSize + patchedBody.length - 4), 169);

  for (const entry of layout.exports) {
    const start = newHeaderSize + entry.offset + (entry.offset >= insertAt ? rateTag.length : 0);
    const size = entry.size + (entry === montage ? rateTag.length : 0);
    entry.record.writeBigInt64LE(BigInt(size), 28);
    entry.record.writeBigInt64LE(BigInt(start), 36);
  }
  const patchedHead = concat(summary,
    head.subarray(layout.nameStart, layout.importStart), nameBlock,
    head.subarray(layout.importStart, layout.exportStart),
    ...layout.exports.map(entry => entry.record),
    head.subarray(layout.exportStart + meta.ExportCount * 104));
  assert.equal(patchedHead.length, newHeaderSize);
  return [patchedHead, patchedBody];
}

function patchMontages(stock, entries, scratch, montagePaths, multiplier, minimumDuration = 0) {
  assert(multiplier >= 1 && Number.isFinite(multiplier));
  if (multiplier === 1) return [];
  const changed = [];
  for (const asset of montagePaths) {
    const name = path.posix.basename(asset);
    const headerEntry = asset + '.uasset';
    const bodyEntry = asset + '.uexp';
    const head = entries.get(headerEntry) ?? stock.get(headerEntry);
    const body = entries.get(bodyEntry) ?? stock.get(bodyEntry);
    const source = path.join(scratch, 'pump-stock', asset);
    stage(source, head, body);
    const properties = montageProperties(source, name);
    const baseRate = rateIn(properties);
    const lengthTag = properties.find(line => line.startsWith('  SequenceLength: '));
    const length = Number(lengthTag?.match(/^  SequenceLength: (\S+) \(FloatProperty\)$/)?.[1]);
    if (minimumDuration) assert(Number.isFinite(length) && length > 0 && baseRate > 0, name);
    const maximumRate = minimumDuration ? Math.max(baseRate, length / minimumDuration) : Infinity;
    const newRate = Math.fround(Math.min(baseRate * multiplier, maximumRate));
    if (newRate === Math.fround(baseRate)) continue;
    if (minimumDuration) assert(length / newRate >= minimumDuration - 0.000001, name);
    const meta = JSON.parse(inspect(source, '^Default__', '--meta'));
    const [patchedHead, patchedBody] = scaleRate(head, body, meta, name, newRate, baseRate);

    const patched = path.join(scratch, 'pump-verify', asset);
    stage(patched, patchedHead, patchedBody);
    const changedProperties = montageProperties(patched, name);
    const nonRate = list => list.filter(line => !line.startsWith('  RateScale: '));
    assert.deepEqual(nonRate(properties), nonRate(changedProperties));
    assert.equal(Math.fround(rateIn(changedProperties)), newRate);
    entries.set(headerEntry, patchedHead);
    entries.set(bodyEntry, patchedBody);
    changed.push(headerEntry, bodyEntry);
    console.log(name, 'montage RateScale:', baseRate, '->', newRate);
  }
  return changed;
}

const patchPumpMontages = (stock, entries, scratch, multiplier) =>
  patchMontages(stock, entries, scratch, montagePaths, multiplier);

module.exports = { patchMontages, patchPumpMontages };

if (require.main === module) {
  const { oldWork, stockPath } = require('../upgrade-reload.cjs');
  const { Pak } = require(path.join(oldWork, 'pak.js'));
  const stock = new Pak(stockPath);
  try {
    patchPumpMontages(stock, new Map(), path.join(__dirname, 'test'), 2);
  } finally {
    stock.close();
  }
}
