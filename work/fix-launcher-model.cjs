'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const prefix = 'CPPFPS/Content/Weapon/GrenadeLauncher/Animations/Weapon/a_wpn_gl_reload_hostage_';
const enter = prefix + 'enter_Anim', loop = prefix + 'loop', exit = prefix + 'exit';
const sources = [
  [enter, '30f782698748c762d6affad5702f20c28d5294f54a444adac3129aa824235a57'],
  [loop, '3e241ac86836fcccefa632b54d9740caeb23390af8b4b66679f17516666a5f36'],
  [exit, '708e7565961605aec3de1ac8d3b331b78188e14db3ae4f6450abb51c1c4ea246'],
];

// Build 15205727. Dual wield reuses the one-handed model sequence. Its
// last sample already matches Exit, but each repeat snaps back by 6.61
// and 2.78 degrees. Keep the key times, sounds, end pose and exit intact.
// These are offsets in the cooked animation .uexp streams, after checking
// the three source digests. No arm, camera or ammo event data is edited.
const tracks = [
  // Loop header, first key, time table, key count, final key of Enter.
  [0x1411, 0x1415, 0x1449, 25, 0xf16],
  [0x1471, 0x1475, 0x14ad, 28, 0xf46],
  [0x13c9, 0x13dd, 0x13fd, 8, 0xee4],
];

function periodic(entry, cycle) {
  for (const [header, first, times, count, last] of tracks) {
    const angular = count !== 8;
    assert.equal(cycle.readUInt32LE(header), (angular ? 0x29000000 : 0x3d000000) + count);
    const offset = i => first + i * (angular ? 2 : 4);
    // Single-axis Fixed48NoW or the low X bits of IntervalFixed32NoW.
    const mask = angular ? 0xffff : 1023;
    const get = i => cycle.readUInt16LE(offset(i)) & mask;
    const anchor = get(count - 1);
    assert.equal(cycle[times], 0);
    assert.equal(cycle[times + count - 1], 30);
    for (let i = 0; i < count - 1; i++) {
      const frame = cycle[times + i];
      assert(frame < cycle[times + i + 1]);
      const weight = Math.sin(Math.PI * frame / 30) ** 2;
      const value = Math.round(anchor + (get(i) - anchor) * weight);
      const other = cycle.readUInt16LE(offset(i)) & ~mask;
      cycle.writeUInt16LE(other | value, offset(i));
    }
    // Enter holds its final pose for 16+ frames. Move the last key only,
    // interpolating to the common seam instead of changing the initial pose.
    if (angular) entry.writeUInt16LE(anchor, last);
    else {
      const x = cycle.readFloatLE(header + 4) + (anchor / 511 - 1) * cycle.readFloatLE(header + 8);
      entry.writeFloatLE(x, last);
    }
  }
}

function applyLauncherModel(stock, entries) {
  const [entry, cycle] = sources.map(([name, hash]) => {
    const bytes = stock.get(name + '.uexp');
    assert.equal(createHash('sha256').update(bytes).digest('hex'), hash, name);
    assert(!entries.has(name + '.uexp') && !entries.has(name + '.uasset'));
    return Buffer.from(bytes);
  });
  periodic(entry, cycle);
  for (const [asset, bytes] of [[enter, entry], [loop, cycle]]) {
    entries.set(asset + '.uasset', stock.get(asset + '.uasset'));
    entries.set(asset + '.uexp', bytes);
  }
}

function verifyLauncherModel(tree, stock) {
  const read = (name, ext) => fs.readFileSync(path.join(tree, name + ext));
  const entry = read(enter, '.uexp'), cycle = read(loop, '.uexp');
  const allowed = [new Set(), new Set()];
  for (const [header, first, times, count, last] of tracks) {
    const angular = count !== 8;
    const stride = angular ? 2 : 4;
    const key = i => cycle.readUInt16LE(first + i * stride) & (angular ? 65535 : 1023);
    const value = i => angular ? 360 / Math.PI * Math.asin((key(i) - 32767) / 32767) :
      cycle.readFloatLE(header + 4) + (key(i) / 511 - 1) * cycle.readFloatLE(header + 8);
    assert.equal(key(0), key(count - 1));
    if (angular) assert.equal(key(0), entry.readUInt16LE(last));
    else assert(Math.abs(value(0) - entry.readFloatLE(last)) < 0.00001);
    for (let j = 0; j < stride; j++) allowed[0].add(last + j);
    for (let i = 0; i < count - 1; i++) {
      const step = Math.abs(value(i + 1) - value(i)) / (cycle[times + i + 1] - cycle[times + i]);
      assert(step < (angular ? 0.41 : 0.014));
      allowed[1].add(first + i * stride);
      allowed[1].add(first + i * stride + 1);
    }
  }
  for (const [idx, name] of [enter, loop].entries()) {
    assert(read(name, '.uasset').equals(stock.get(name + '.uasset')));
    const before = stock.get(name + '.uexp'), after = [entry, cycle][idx];
    assert.equal(before.length, after.length);
    for (let i = 0; i < before.length; i++) if (before[i] !== after[i]) assert(allowed[idx].has(i), name);
  }
}

module.exports = { applyLauncherModel, verifyLauncherModel };
