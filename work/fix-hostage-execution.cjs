'use strict';

const assert = require('node:assert/strict');
const { concat, f32, field, i32, importIndex, inspect, instance, letFloat, op, readScript, sequence, token } =
  require('./upgrade-reload.cjs');
const { addDeps, getExport, rewrite } = require('./upgrade-cheat-persistence.cjs');

// Native StartKillHostage already sets both montage play rates. UE compares
// (end - position) / play rate against a separate, explicit lead time. A 1.5 s
// clip at 50x has only 0.03 s left at frame zero, so an unscaled 0.25 s lead
// starts fading it out immediately. Variant 02 and enemy clips have zero lead.
const clips = ['01', '03', '04', 'front_01'].map(id => 'a_sword_hostage_execution_' + id + '_Montage');
const trigger = 'BlendOutTriggerTime';
const lead = 0.25;
const events = [
  ['BPActivateSlowMoFX', true, 3],
  ['BPDectivateSlowMoFX', false, 3],
  ['ReceiveBeginPlay', false, 2],
  ['ReceiveEndPlay', false, 2],
];
const pointer = ref => op(i32(ref), 8);

function patchHostageExecution(asset, rates) {
  const scale = rates.world / rates.player;
  if (scale === 1) return [asset.head, asset.body];
  assert(Number.isFinite(scale) && scale > 0);
  const names = [...asset.meta.Names];
  if (!names.includes(trigger)) names.push(trigger);
  const imp = name => importIndex(asset.meta, name);
  const montage = imp('AnimMontage');
  const valid = imp('IsValid');
  const references = clips.map(imp);
  const property = field(names.indexOf(trigger), montage);
  const depInserts = [];
  const edits = events.map(([event, active, trailing]) => {
    const script = readScript(asset.file, event);
    const at = script.statements.at(-trailing);
    assert.match(at.desc, trailing === 3 ? /^LocalFinalFunction\(StackNode=ExecuteUbergraph_PlayerBP/ : /^Return\(/);
    // Appending after the existing blend edits leaves every original branch
    // destination intact, including the final validity guard which lands here.
    for (const s of script.statements) {
      if ([6, 7, 0x4c].includes(s.bytes[0])) assert(s.bytes.readInt32LE(1) <= at.address, event);
    }
    let cursor = at.address;
    const commands = references.map(ref => {
      const object = sequence(token(0x20), pointer(ref));
      const check = sequence(token(0x68), pointer(valid), object, token(0x16));
      const read = instance(property);
      const target = sequence(token(0x19), object, op(i32(read.size)), property, read);
      const set = letFloat(property, target, f32(active ? lead * scale : lead));
      cursor += 5 + check.size + set.size;
      return sequence(token(7), op(i32(cursor)), check, set);
    });
    const code = sequence(op(asset.body.subarray(script.start, at.offset), at.address), ...commands,
      op(asset.body.subarray(at.offset, script.start + script.size), script.memory - at.address));
    addDeps(asset, getExport(asset, event).record, [valid, montage, ...references], depInserts);
    return { start: script.start - 8, end: script.start + script.size,
      bytes: concat(i32(code.size, code.bytes.length), code.bytes) };
  });
  return rewrite(asset, { names, edits, depInserts });
}

function verifyHostageExecution(file, rates) {
  const meta = JSON.parse(inspect(file, '^Default__', '--meta'));
  const equal = rates.world === rates.player;
  for (const [event, active] of events) {
    const { statements } = readScript(file, event);
    const writes = statements.filter(s => s.desc.startsWith('Let(Property=[' + trigger + '@AnimMontage#'));
    assert.equal(writes.length, equal ? 0 : clips.length, event);
    for (const [i, s] of writes.entries()) {
      const index = statements.indexOf(s);
      const guard = statements[index - 1];
      const ref = 'ObjectConst(Value=None#' + importIndex(meta, clips[i]) + ')';
      assert.match(guard.desc, /^JumpIfNot.*StackNode=IsValid#/);
      assert(guard.desc.includes(ref) && s.desc.includes(ref), clips[i]);
      assert.equal(guard.bytes.readInt32LE(1), statements[index + 1].address);
      assert.match(s.desc, /Context.*Offset=9.*InstanceVariable.*BlendOutTriggerTime@AnimMontage/);
      const expected = active ? lead * rates.world / rates.player : lead;
      assert(s.bytes.subarray(-5).equals(f32(expected).bytes), clips[i]);
    }
  }
}

module.exports = { patchHostageExecution, verifyHostageExecution };
