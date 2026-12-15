'use strict';

const assert = require('node:assert/strict');
const { concat, f32, field, i32, importIndex, instance, letFloat, one, op, readScript, sequence, token } =
  require('./upgrade-reload.cjs');
const { addDeps, getExport, rewrite } = require('./upgrade-cheat-persistence.cjs');
const { addPrivateFloats } = require('./upgrade-focus-animation.cjs');

const update = 'SlideUpdate';
const scan = 'SlideMelee';
const elapsed = 'ModSlideHitElapsed';
const call = (kind, index, ...args) => sequence(token(kind), op(i32(index), 8), ...args, token(0x16));
const guard = (address, test, body) =>
  sequence(token(7), op(i32(address + 5 + test.size + body.size)), test, body);

// Insert after complete instructions. Only falling through the original
// instruction runs its addition; direct branches still reach the original target.
function insertAfter(script, additions) {
  const offsets = new Map();
  const parts = [];
  let cursor = 0;
  for (const [index, item] of script.statements.entries()) {
    assert(!/ComputedJump|SwitchValue|SkipOffsetConst/.test(item.desc), item.desc);
    offsets.set(item.address, cursor);
    const width = (script.statements[index + 1]?.address ?? script.memory) - item.address;
    const original = op(Buffer.from(item.bytes), width);
    parts.push({ original });
    cursor += width;
    if (!additions.has(item)) continue;
    const extra = additions.get(item)(cursor);
    parts.push({ extra });
    cursor += extra.size;
  }
  const code = sequence(...parts.map(({ original, extra }) => {
    if (extra) return extra;
    if ([0x06, 0x07, 0x4c].includes(original.bytes[0])) {
      const target = offsets.get(original.bytes.readInt32LE(1));
      assert(target !== undefined);
      original.bytes.writeInt32LE(target, 1);
    }
    return original;
  }));
  return { start: script.start - 8, end: script.start + script.size,
    bytes: concat(i32(code.size, code.bytes.length), code.bytes) };
}

function patchSlideHit(asset, rates) {
  if (rates.world === rates.player) return [asset.head, asset.body];
  const names = [...asset.meta.Names];
  const { owner, edit } = addPrivateFloats(asset, names, 'PlayerBP_C', 'InvisLerpedWeight', [elapsed]);
  const member = name => field(names.indexOf(name), owner);
  const age = member(elapsed);
  const frequency = instance(member('SlideMeleeFreq'));
  const setAge = value => letFloat(age, instance(age), value);
  const imp = name => importIndex(asset.meta, name);
  const math = (name, ...args) => call(0x68, imp(name), ...args);
  const active = math('Greater_FloatFloat', instance(age), f32(0));
  const depInserts = [];
  const tick = readScript(asset.file, update);
  const delta = one(tick.statements, s => s.desc.startsWith('Let(Property=[LocalDeltaSeconds@SlideUpdate'));
  assert.match(delta.desc, /Assignment=LocalVariable\(Variable=\[Delta@SlideUpdate/);
  assert.match(tick.statements[tick.statements.indexOf(delta) + 1].desc, /^JumpIfNot.*bIsSliding@/);
  const step = op(delta.bytes.subarray(17, 34), 9);
  assert.equal(step.bytes[0], 0);

  // Entering Focus, retain time already spent waiting before this movement
  // frame. Carry a partially elapsed interval across both Focus and slide ends.
  // Once eligible, freeze until the next actual overlap query, even if empty.
  const now = math('GetTimeSeconds', token(0x17));
  const previous = math('Subtract_FloatFloat', now, math('GetWorldDeltaSeconds', token(0x17)));
  const priorAge = math('Subtract_FloatFloat', previous, instance(member('SlideMeleeLastTime')));
  const base = math('SelectFloat', instance(age), math('FClamp', priorAge, f32(0), f32(1)), active);
  const advance = setAge(math('Add_FloatFloat', base, step));
  const tracking = math('BooleanOR', active, call(0x1c, imp('GetIsSlowMoActive')));
  const pending = math('LessEqual_FloatFloat', instance(age), frequency);
  const tickEdit = insertAfter(tick, new Map([
    [delta, at => guard(at, math('BooleanAND', tracking, pending), advance)],
  ]));
  addDeps(asset, getExport(asset, update).record, ['GetTimeSeconds', 'GetWorldDeltaSeconds', 'GetIsSlowMoActive',
    'Add_FloatFloat', 'Subtract_FloatFloat', 'Greater_FloatFloat', 'LessEqual_FloatFloat', 'SelectFloat',
    'FClamp', 'BooleanOR', 'BooleanAND'].map(imp), depInserts);

  // Keep the stock world-time check for entirely ordinary intervals, and the
  // original world timestamps for PlayerBP and the NPC. Only override the
  // eligibility boolean when this interval includes a Focus movement frame.
  const hit = readScript(asset.file, scan);
  const compare = one(hit.statements, s => /^LetBool.*StackNode=Less_FloatFloat/.test(s.desc));
  const gate = hit.statements[hit.statements.indexOf(compare) + 1];
  assert.match(gate.desc, /^PopExecutionFlowIfNot.*CallFunc_Less_FloatFloat_ReturnValue@/);
  assert(gate.bytes.subarray(1).equals(compare.bytes.subarray(1, 18)));
  const ready = sequence(token(0x14), op(gate.bytes.subarray(1), 9),
    math('Less_FloatFloat', frequency, instance(age)));
  const stamp = one(hit.statements, s => s.desc.startsWith('Let(Property=[SlideMeleeLastTime@'));
  assert.match(stamp.desc, /GetTimeSeconds_ReturnValue_1@/);
  const hitEdit = insertAfter(hit, new Map([
    [compare, at => guard(at, active, ready)],
    [stamp, () => setAge(f32(0))],
  ]));
  addDeps(asset, getExport(asset, scan).record, ['Greater_FloatFloat', 'Less_FloatFloat'].map(imp), depInserts);
  return rewrite(asset, { names, depInserts, edits: [edit, tickEdit, hitEdit] });
}

function verifySlideHit(file, rates) {
  const tick = readScript(file, update).statements;
  const hit = readScript(file, scan).statements;
  for (const statements of [tick, hit]) {
    const targets = new Set(statements.map(s => s.address));
    for (const s of statements.filter(s => [6, 7, 0x4c].includes(s.bytes[0]))) {
      assert(targets.has(s.bytes.readInt32LE(1)), s.desc);
    }
  }
  one(hit, s => s.desc.includes('cheat.SlideNoDamage'));
  one(hit, s => /SlideKickCollision@.*GetOverlappingActors#/.test(s.desc));
  one(hit, s => /LastSlidIntoTime@.*GetGameTimeInSeconds/.test(s.desc));
  const stamp = one(hit, s => s.desc.startsWith('Let(Property=[SlideMeleeLastTime@'));
  const empty = one(hit, s => /^JumpIfNot.*Less_IntInt_ReturnValue@/.test(s.desc));
  assert.equal(empty.bytes.readInt32LE(1), hit[hit.indexOf(stamp) - 1].address);
  if (rates.world === rates.player) {
    assert(![...tick, ...hit].some(s => s.desc.includes(elapsed)));
    return;
  }
  const step = one(tick, s => s.desc.startsWith('Let(Property=[' + elapsed + '@'));
  assert.match(step.desc, /Add_FloatFloat.*SelectFloat.*LocalDeltaSeconds@/);
  const index = tick.indexOf(step);
  assert.match(tick[index - 1].desc, /JumpIfNot.*GetIsSlowMoActive.*SlideMeleeFreq@/);
  assert.equal(tick[index - 1].bytes.readInt32LE(1), tick[index + 1].address);
  assert.match(tick[index + 1].desc, /^JumpIfNot.*bIsSliding@/);
  const compare = one(hit, s => /^LetBool.*Less_FloatFloat#.*SlideMeleeFreq@.*ModSlideHitElapsed@/.test(s.desc));
  const i = hit.indexOf(compare);
  assert.match(hit[i - 1].desc, /^JumpIfNot.*Greater_FloatFloat.*ModSlideHitElapsed@/);
  assert.equal(hit[i - 1].bytes.readInt32LE(1), hit[i + 1].address);
  assert.match(hit[i + 1].desc, /^PopExecutionFlowIfNot.*Less_FloatFloat_ReturnValue@/);
  assert.match(hit[hit.indexOf(stamp) + 1].desc, /^Let.*ModSlideHitElapsed@.*FloatConst\(Value=0\)/);
}

module.exports = { patchSlideHit, verifySlideHit };
