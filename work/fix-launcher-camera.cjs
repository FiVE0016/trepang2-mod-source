'use strict';

const assert = require('node:assert/strict');
const { concat, f32, field, i32, importIndex, instance, letFloat, one, op, readScript, sequence, token } =
  require('./upgrade-reload.cjs');
const { addDeps, ensureFunctionImport, getExport, rewrite } = require('./upgrade-cheat-persistence.cjs');

const camera = 'Update FPCamera Comp Parent';
const clip = 'a_gl_reload_hostage_Montage';
const keep = 0.06;
const combine = s => /^Let\(Property=\[CallFunc_ComposeRotators_ReturnValue_5@/.test(s.desc);
const local = key => sequence(token(0), key);
const context = (obj, code) => sequence(token(0x19), obj, op(i32(code.size)), op(i32(0, 0), 8), code);

// Both hand meshes contribute their own camera track before the game adds
// legs, springs and movement. The one-handed GL loop has a 3.94-degree
// single-frame turn, repeated twice per pair. Attenuate each loop locally.
// Keep the enter/exit rotations, the actual hands and all other sources.
function patchLauncherCamera(asset) {
  const names = [...asset.meta.Names], imports = [], depInserts = [];
  const namesUsed = new Map();
  const ref = (key, template) => {
    if (!namesUsed.has(key)) namesUsed.set(key, template ?
      ensureFunctionImport(asset, names, imports, key, template) : importIndex(asset.meta, key));
    return namesUsed.get(key);
  };
  const call = (kind, method, ...args) => sequence(token(kind), op(i32(method), 8), ...args, token(0x16));
  const math = (fn, ...args) => call(0x68, ref(fn), ...args);
  const script = readScript(asset.file, camera);
  const { statements } = script;
  const sum = one(statements, combine);
  assert.match(sum.desc, /ComposeRotators#.*ComposeRotators_ReturnValue_4@.*SelectRotator_ReturnValue@/);
  const event = getExport(asset, camera);
  const owner = asset.layout.exports.indexOf(event) + 1;
  const key = (label, suffix = 0) => {
    assert(names.includes(label));
    return field(names.indexOf(label), owner, suffix);
  };
  const right = key('CallFunc_ComposeRotators_ReturnValue', 5);
  const left = key('CallFunc_SelectRotator_ReturnValue');
  for (const prop of [right, left]) assert(sum.bytes.includes(local(prop).bytes));
  const dual = local(key('CallFunc_GetIsDualWielding_ReturnValue'));
  assert(statements.some(s => s.desc.includes('StackNode=SelectRotator#') && s.bytes.includes(dual.bytes)));
  const controls = [];
  const skip = (condition, target) => {
    const part = sequence(token(7), op(i32(0)), condition);
    controls.push([part, target]);
    return part;
  };
  const lane = (name, prop, next) => {
    const mesh = instance(field(names.indexOf(name), ref('BasePlayer')));
    const anim = context(mesh, call(0x1c, ref('GetAnimInstance')));
    const montage = context(anim, call(0x1c, ref('GetCurrentActiveMontage', 'Montage_Play')));
    const position = context(anim, call(0x1c, ref('Montage_GetPosition', 'Montage_Play'), montage));
    const title = call(0x68, ref('GetObjectName', 'GetDisplayName'), montage);
    const matches = call(0x68, ref('EqualEqual_StrStr', 'Conv_FloatToString'), title,
      op(Buffer.from('\x1f' + clip + '\0', 'ascii')));
    const tests = [math('IsValid', mesh), math('IsValid', anim), math('IsValid', montage),
      matches, math('GreaterEqual_FloatFloat', position, f32(1.0008912)), math('Less_FloatFloat', position, f32(2))];
    return [...tests.map(test => skip(test, next)),
      letFloat(prop, local(prop), math('Multiply_RotatorFloat', local(prop), f32(keep)))];
  };
  const first = skip(dual, 'end');
  const a = lane('Mesh1P', right, 'left'), b = lane('Mesh1P2', left, 'end');
  const size = ops => ops.reduce((total, part) => total + part.size, 0);
  const next = sum.address + first.size + size(a);
  for (const [part, label] of controls) part.bytes.writeInt32LE(label === 'left' ? next : next + size(b), 1);
  const extra = sequence(first, ...a, ...b);

  const branch = one(statements, s => [6, 7, 0x4c].includes(s.bytes[0]));
  const end = statements.at(-2);
  assert.equal(branch.bytes[0], 7);
  assert.equal(branch.bytes.readInt32LE(1), end.address);
  assert(branch.address < sum.address);
  const head = Buffer.from(asset.body.subarray(script.start, sum.offset));
  head.writeInt32LE(end.address + extra.size, branch.offset + 1 - script.start);
  const body = concat(head, extra.bytes, asset.body.subarray(sum.offset, script.start + script.size));
  addDeps(asset, event.record, [...namesUsed.values()], depInserts);
  return rewrite(asset, { names, imports, depInserts, edits: [{
    start: script.start - 8, end: script.start + script.size,
    bytes: concat(i32(script.memory + extra.size, body.length), body),
  }] });
}

function verifyLauncherCamera(file) {
  const { statements: s } = readScript(file, camera);
  const sum = one(s, combine);
  const at = s.indexOf(sum);
  assert.match(s[at - 15].desc, /^JumpIfNot.*GetIsDualWielding_ReturnValue@/);
  assert.equal(s[at - 15].bytes.readInt32LE(1), sum.address);
  for (const [start, mesh, dest] of [[at - 14, 'Mesh1P', 'ComposeRotators_ReturnValue_4'],
    [at - 7, 'Mesh1P2', 'SelectRotator_ReturnValue']]) {
    for (const [i, part] of s.slice(start, start + 6).entries()) {
      assert.equal(part.bytes[0], 7);
      assert.equal(part.bytes.readInt32LE(1), s[start + 7].address);
      assert(part.desc.includes(mesh + '@BasePlayer#'));
      assert.match(part.desc, [/IsValid#/, /IsValid#.*GetAnimInstance#/, /IsValid#.*GetCurrentActiveMontage#/,
        /EqualEqual_StrStr#.*GetObjectName#.*"a_gl_reload_hostage_Montage"/,
        /GreaterEqual_FloatFloat#.*Montage_GetPosition#.*Value=1\.00089/,
        /Less_FloatFloat#.*Montage_GetPosition#.*Value=2\)/][i]);
    }
    const write = s[start + 6];
    assert(write.desc.startsWith('Let(Property=[CallFunc_' + dest + '@'));
    assert.match(write.desc, /LocalVariable.*Multiply_RotatorFloat#.*LocalVariable/);
    assert(write.bytes.subarray(-6, -1).equals(f32(keep).bytes));
  }
  assert.equal(s.find(x => x.bytes[0] === 7).bytes.readInt32LE(1), s.at(-2).address);
  assert.match(s[at + 1].desc, /ComposeRotators#.*ComposeRotators_ReturnValue_5@.*ComposeRotators_ReturnValue_3@/);
}

module.exports = { patchLauncherCamera, verifyLauncherCamera };
