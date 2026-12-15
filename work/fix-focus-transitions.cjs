'use strict';

const assert = require('node:assert/strict');
const { concat, f32, field, i32, importIndex, instance, one, op, readScript, sequence, token } =
  require('./upgrade-reload.cjs');
const { addDeps, getExport, rewrite } = require('./upgrade-cheat-persistence.cjs');

const graph = 'ExecuteUbergraph_PlayerBP';
const hit = 'PlayHostageHitReaction';
const legs = 'GetLerpDT';
const delta = 'ModFeedbackDelta';
const turns = [0x30f5, 0x339a, 0x3526];
const call = (type, index, ...args) => sequence(token(type), op(i32(index), 8), ...args, token(0x16));
const jump = address => sequence(token(6), op(i32(address)));
const at = (items, address) => one(items, s => s.address === address);

// The two arrays in PlayHostageHitReaction share the same random index.
// Both have a zero blend-out trigger and the default 0.25 s fade.
const reactionBlendTimings = ['01', '02', '03'].flatMap(id => {
  const path = 'CPPFPS/Content/Character/Player/Animation/a_player_hostage_hit_' + id;
  return [[path + '_Montage', 0.025, 0.25], [path + '_enemy_Montage', 0.1, 0.25]];
});

// Position, function, stock rate or duration, serialized bytes after the float.
// Release via this path occurs when a third party kills the held character.
const sites = {
  [hit]: [
    [0x218, 'PlayAnimMontage', 1, 10],
    [0x269, 'StopSlotAnimation', 0.01, 10],
    [0x2d6, 'Montage_Play', 1, 9],
  ],
  [graph]: [
    [0x744e, 'Montage_StopGroupByName', 0.1, 10],
    [0x74aa, 'Montage_Stop', 0.1, 2],
    ...[0x787e, 0x78f1, 0x7964, 0x79d7].map(address => [address, 'Montage_Play', 1, 9]),
  ],
};
const scale = (rates, value) => value === 1 ? rates.player / rates.world : value * rates.world / rates.player;

// Keep all event entries, branches, nested switches and latent continuations at
// the original VM addresses. Only the selected expressions take a short detour.
function redirect(script, replacements) {
  const { statements, memory, start, size } = script;
  assert.equal(statements.at(-2).desc, 'Return(ReturnExpression=Nothing)');
  assert.equal(statements.at(-1).desc, 'EndOfScript');
  const extra = [];
  let cursor = memory - 1;
  const body = statements.slice(0, -1).map((s, i) => {
    const resume = statements[i + 1].address;
    const width = resume - s.address;
    if (!replacements.has(s)) return op(s.bytes, width);
    const replacement = replacements.get(s);
    const block = sequence(op(replacement.bytes, width + replacement.growth), jump(resume));
    const branch = sequence(jump(cursor), op(Buffer.alloc(width - 5, 0x0b)));
    extra.push(block);
    cursor += block.size;
    return branch;
  });
  assert.equal(extra.length, replacements.size);
  const code = sequence(...body, ...extra, token(0x53));
  return { start: start - 8, end: start + size, bytes: concat(i32(code.size, code.bytes.length), code.bytes) };
}

function patchTransitions(asset, rates) {
  if (rates.world === rates.player) return [asset.head, asset.body];
  const imp = name => importIndex(asset.meta, name);
  const focus = call(0x1c, imp('GetIsSlowMoActive'));
  const select = (active, idle) => call(0x68, imp('SelectFloat'), active, idle, focus);
  const owner = asset.layout.exports.indexOf(getExport(asset, 'PlayerBP_C')) + 1;
  const name = asset.meta.Names.indexOf(delta);
  assert(name >= 0, 'Apply patchFeedback first');
  const frame = instance(field(name, owner));
  const depInserts = [];
  const edits = Object.entries(sites).map(([event, actions]) => {
    const script = readScript(asset.file, event);
    const replacements = new Map();
    const deps = ['GetIsSlowMoActive', 'SelectFloat'];
    for (const [address, fn, seconds, tail] of actions) {
      const s = at(script.statements, address);
      assert(s.desc.includes('Name=' + fn + ',') || s.desc.includes('StackNode=' + fn + '#'), fn);
      const original = Buffer.from(s.bytes);
      const value = f32(seconds);
      const start = original.length - tail - value.bytes.length;
      assert(original.subarray(start, start + 5).equals(value.bytes));
      const replacement = select(f32(scale(rates, seconds)), value);
      const growth = replacement.size - value.size;
      // Both contexts reference a single object field. Plays store a float
      // result first; stops have no destination.
      const context = seconds === 1 ? 34 : 0;
      assert.equal(original[context], 0x19);
      const skip = context + 18;
      original.writeInt32LE(original.readInt32LE(skip) + growth, skip);
      replacements.set(s, { growth,
        bytes: concat(original.subarray(0, start), replacement.bytes, original.subarray(start + 5)) });
    }
    if (event === graph) {
      // The sword lunge already scales its travel duration. Match only the
      // existing automatic turn, preserving movement, target, and input events.
      const bounded = call(0x68, imp('FClamp'), frame, f32(0), f32(0.1));
      for (const address of turns) {
        const s = at(script.statements, address);
        assert.match(s.desc, /Multiply_FloatFloat#.*GetWorldDeltaSeconds_ReturnValue_1@.*FloatConst\(Value=10\)/);
        const source = op(s.bytes.subarray(-23, -6), 9);
        assert.equal(source.bytes[0], 0);
        const replacement = select(bounded, source);
        replacements.set(s, { growth: replacement.size - source.size,
          bytes: concat(s.bytes.subarray(0, -23), replacement.bytes, s.bytes.subarray(-6)) });
      }
      deps.push('FClamp');
    }
    addDeps(asset, getExport(asset, event).record, deps.map(imp), depInserts);
    return redirect(script, replacements);
  });

  // GetLerpDT is used for sliding leg yaw and ground alignment. Keep the
  // original exponential interpolation, changing only the exponent's clock.
  const lerp = at(readScript(asset.file, legs).statements, 0x71);
  assert.match(lerp.desc, /MultiplyMultiply_FloatFloat#.*GetWorldDeltaSeconds_ReturnValue@GetLerpDT/);
  const end = lerp.offset + lerp.bytes.length - 1;
  assert.equal(lerp.bytes.at(-18), 0);
  edits.push({ start: end - frame.bytes.length, end, bytes: frame.bytes });
  return rewrite(asset, { names: asset.meta.Names, edits, depInserts });
}

function verifyTransitions(file, rates) {
  const changed = rates.world !== rates.player;
  for (const [event, actions] of Object.entries(sites)) {
    const items = readScript(file, event).statements;
    function result(address) {
      const branch = at(items, address);
      if (!changed) return branch;
      assert.equal(branch.bytes[0], 6);
      const body = at(items, branch.bytes.readInt32LE(1));
      const resume = items[items.indexOf(body) + 1];
      assert.equal(resume.bytes[0], 6);
      const next = items.slice(items.indexOf(branch) + 1).find(s => s.bytes[0] !== 0x0b);
      assert.equal(resume.bytes.readInt32LE(1), next.address);
      assert.match(body.desc, /SelectFloat#.*GetIsSlowMoActive#/);
      return body;
    }
    for (const [address, fn, value, tail] of actions) {
      const s = result(address);
      assert(s.desc.includes(fn), fn);
      if (changed) assert(s.bytes.includes(concat(f32(scale(rates, value)).bytes, f32(value).bytes)));
      else assert(s.bytes.subarray(-tail - 5, -tail).equals(f32(value).bytes));
    }
    if (event === graph) {
      for (const address of turns) {
        const s = result(address);
        assert.match(s.desc, /Multiply_FloatFloat#.*GetWorldDeltaSeconds_ReturnValue_1@.*FloatConst\(Value=10\)/);
        assert.equal(s.desc.includes(delta + '@'), changed);
      }
      assert.match(at(items, 0x3032).desc, /Divide_FloatFloat#.*GetWorldDeltaSeconds.*SwordHoning_TravelSpeed/);
    }
  }
  const lerp = at(readScript(file, legs).statements, 0x71);
  assert.match(lerp.desc, /MultiplyMultiply_FloatFloat#/);
  assert.equal(lerp.desc.includes(delta + '@'), changed);
}

module.exports = { patchTransitions, verifyTransitions, reactionBlendTimings };
