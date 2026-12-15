'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const { concat, f32, field, i32, importIndex, inspect, instance, letFloat, one, op, readScript, sequence, token } =
  require('./upgrade-reload.cjs');
const { addDeps, ensureFunctionImport, getExport, loadAsset, replaceExport, rewrite, write } =
  require('./upgrade-cheat-persistence.cjs');
const { addPrivateFloats } = require('./upgrade-focus-animation.cjs');

const swordPath = 'CPPFPS/Content/Weapon/Sword/BP_Sword';
const hudPath = 'CPPFPS/Content/UI/PlayerHUD2';
const visibility = 'UpdateShowCrossHair';
const swordDefaults = 'Default__BP_Sword_C';
const windupFactor = 'SlowMoWindupFactor';
const stockWindupFactor = 2;
const poll = 'UpdateHoneTargetStatus';
const charged = 'OnSwordMelee_StabCharged';
const stamp = 'ModHoneLastCheck';
const swordGraph = 'ExecuteUbergraph_BP_Sword';
const focusEvents = [['BPActivateSlowMoFX', true], ['BPDectivateSlowMoFX', false]];

function patchStabTimer(asset) {
  const { start, size, memory, statements } = readScript(asset.file, swordGraph);
  const timer = one(statements, s => /K2_SetTimer#.*"DelayedStabAttack"/.test(s.desc));
  const before = statements[statements.indexOf(timer) - 1];
  const after = statements[statements.indexOf(timer) + 1];
  assert.match(before.desc, /Divide_FloatFloat#.*K2Node_CustomEvent_Delay@.*FloatConst\(Value=2\)/);
  assert.match(timer.desc, /Self, StringConst.*Divide_FloatFloat_ReturnValue_1@.*False, FloatConst\(Value=0\), FloatConst\(Value=0\)/);
  assert.equal(after.desc, 'PopExecutionFlow');
  // The unused K2 handle can be dropped. Reuse the same scaled timer
  // component that this graph already uses for the two sword trail events.
  const source = one(statements, s => /ScaledTimerComp@.*SetTimer#.*"StartSwordTrail"/.test(s.desc));
  const target = instance(field(asset.meta.Names.indexOf('ScaledTimerComp'), importIndex(asset.meta, 'BaseWeapon')));
  const method = op(i32(importIndex(asset.meta, 'SetTimer')), 8);
  assert(source.bytes.subarray(1, 18).equals(target.bytes));
  assert(source.bytes.subarray(30, 35).equals(sequence(token(0x1c), method).bytes));
  const delay = op(before.bytes.subarray(17, 34), 9);
  assert.equal(delay.bytes[0], 0);
  assert(timer.bytes.subarray(-29, -12).equals(delay.bytes));
  // The supplied delay is already in world seconds. True skips the initial
  // conversion, but the component still rescales the remaining time on each
  // Focus change. Both timer paths use the same owner and function name.
  const call = sequence(token(0x1c), method, op(Buffer.from('\x1fDelayedStabAttack\0', 'ascii')),
    delay, token(0x27), token(0x16));
  const schedule = sequence(token(0x19), target, op(i32(call.size, 0, 0), 12), call);
  // Keep every event entry, switch and jump in this shared graph stationary.
  const pad = after.address - timer.address - schedule.size;
  assert.equal(pad, 7);
  const body = concat(asset.body.subarray(start, timer.offset), schedule.bytes,
    Buffer.alloc(pad, 0x0b), asset.body.subarray(after.offset, start + size));
  return { start: start - 8, end: start + size, bytes: concat(i32(memory, body.length), body) };
}

function verifyStabTimer(file, rates) {
  const { statements } = readScript(file, swordGraph);
  const timer = one(statements, s => /SetTimer#.*"DelayedStabAttack"/.test(s.desc));
  assert.equal(timer.address, 0x1035);
  if (rates.world === rates.player) assert.match(timer.desc, /K2_SetTimer#.*"DelayedStabAttack"/);
  else {
    assert.match(timer.desc, /^Context.*ScaledTimerComp@BaseWeapon#.*Offset=39,.*StackNode=SetTimer#.*"DelayedStabAttack".*Divide_FloatFloat_ReturnValue_1@.*True\]\)\)$/);
    const i = statements.indexOf(timer);
    assert.deepEqual(statements.slice(i + 1, i + 8).map(s => s.bytes[0]), Array(7).fill(0x0b));
  }
  const at = addr => one(statements, s => s.address === addr);
  assert.equal(at(0x0ffd).bytes.readInt32LE(1), 0x107a);
  assert.equal(at(0x1079).desc, 'PopExecutionFlow');
  assert.match(at(0x107a).desc, /^LocalVirtualFunction.*DelayedStabAttack/);
  assert.match(at(0x10fe).desc, /K2_ClearTimer#.*Self.*"DelayedStabAttack"/);
}

function patchHonePolling(asset, names, imports, depInserts, rates) {
  // Keep the original looping timer. It is the authoritative lifetime of the
  // reticle across cancellation, release, holstering and skin changes. Only
  // supplement its slow ticks in Focus, without rearming it at a faster rate
  // that could carry over into normal time.
  const graph = readScript(asset.file, 'ExecuteUbergraph_BP_Sword').statements;
  const timer = one(graph, s => s.desc.includes('K2_SetTimer#') && s.desc.includes(poll));
  assert.match(timer.desc, /FloatConst\(Value=0\.05\), True/);
  const stop = readScript(asset.file, 'StopHoneTargetStatusUpdate').statements;
  assert.match(stop[0].desc, /K2_ClearTimer.*UpdateHoneTargetStatus/);
  const { owner, edit } = addPrivateFloats(asset, names, 'BP_Sword_C', 'Swing_Alpha', [stamp]);
  const imp = name => importIndex(asset.meta, name);
  const clock = ensureFunctionImport(asset, names, imports, 'GetAudioTimeSeconds', 'GetTimeSeconds');
  const active = ensureFunctionImport(asset, names, imports, 'K2_IsTimerActive', 'K2_ClearTimer');
  const playerClass = imp('BaseWeaponBP_C');
  const player = instance(field(names.indexOf('Player'), playerClass));
  const last = field(names.indexOf(stamp), owner);
  const call = (type, index, ...args) => sequence(token(type), op(i32(index), 8), ...args, token(0x16));
  const math = (fn, ...args) => call(0x68, fn, ...args);
  const self = token(0x17);
  const now = math(clock, self);
  const valid = math(imp('IsValid'), player);
  const focus = call(0x1c, imp('GetIsSlowMoActive'));
  const focused = sequence(token(0x19), player, op(i32(focus.size, 0, 0), 12), focus);
  const running = math(active, self, op(Buffer.from('\x1f' + poll + '\0', 'ascii')));
  const elapsed = math(imp('Subtract_FloatFloat'), now, instance(last));
  const due = math(imp('GreaterEqual_FloatFloat'), elapsed, f32(0.05 / rates.player));
  const update = sequence(token(0x45), op(i32(names.indexOf(poll), 0), 12), token(0x16));
  const refresh = sequence(letFloat(last, instance(last), now), update);
  const wrap = event => {
    const { statements, start, size } = readScript(asset.file, event);
    const body = statements.slice(0, -2);
    const end = statements.at(-2);
    assert.equal(end.desc, 'Return(ReturnExpression=Nothing)');
    assert.equal(body.length, event === charged ? 1 : 2);
    assert.match(body.at(-1).desc, /^LocalFinalFunction\(StackNode=ExecuteUbergraph_BP_Sword/);
    const original = op(concat(...body.map(s => s.bytes)), end.address);
    const checks = [valid, focused, running];
    if (event !== charged) checks.push(due);
    const finish = checks.reduce((n, check) => n + 5 + check.size, original.size + refresh.size);
    const code = sequence(original, ...checks.map(test => sequence(token(7), op(i32(finish)), test)),
      refresh, token(4), token(11), token(0x53));
    addDeps(asset, getExport(asset, event).record, [playerClass, active, clock,
      ...['IsValid', 'GetIsSlowMoActive', 'Subtract_FloatFloat', 'GreaterEqual_FloatFloat'].map(imp)], depInserts);
    return { start: start - 8, end: start + size, bytes: concat(i32(code.size, code.bytes.length), code.bytes) };
  };
  return [edit, wrap(charged), wrap('ReceiveTick')];
}

function verifyHonePolling(file, rates) {
  const meta = JSON.parse(inspect(file, '^Default__', '--meta'));
  const player = instance(field(meta.Names.indexOf('Player'), importIndex(meta, 'BaseWeaponBP_C')));
  for (const event of [charged, 'ReceiveTick']) {
    const { statements } = readScript(file, event);
    const guards = statements.filter(s => s.bytes[0] === 7);
    assert.equal(guards.length, event === charged ? 3 : 4);
    for (const guard of guards) assert.equal(guard.bytes.readInt32LE(1), statements.at(-2).address);
    assert.match(guards[0].desc, /IsValid.*Player@/);
    assert(guards[0].bytes.includes(player.bytes));
    assert.match(guards[1].desc, /GetIsSlowMoActive/);
    assert.match(guards[2].desc, /K2_IsTimerActive.*UpdateHoneTargetStatus/);
    if (event === 'ReceiveTick') {
      assert.match(guards[3].desc, /GetAudioTimeSeconds.*ModHoneLastCheck/);
      assert(guards[3].bytes.includes(f32(0.05 / rates.player).bytes));
    }
    assert.match(statements.at(-4).desc, /ModHoneLastCheck.*GetAudioTimeSeconds/);
    assert.match(statements.at(-3).desc, /^LocalVirtualFunction.*UpdateHoneTargetStatus/);
  }
}

// All Weapons ADS hides WBCrosshair every frame, even while BP_Sword has
// successfully marked a target. Give only that live lock its own display
// path. Control, scope, ammo and the user's crosshair option remain native.
function patchSwordReticle(hud) {
  const script = readScript(hud.file, visibility);
  const { statements } = script;
  const at = address => one(statements, s => s.address === address);
  const gate = one(statements, s => /^JumpIfNot.*CallFunc_IsCheatAllWeaponsADS_ReturnValue@/.test(s.desc));
  const hide = statements[statements.indexOf(gate) + 1];
  const show = at(gate.bytes.readInt32LE(1));
  assert.match(hide.desc, /WBCrosshair@.*SetVisibility.*ByteConst\(Value=1\)/);
  assert.match(show.desc, /WBCrosshair@.*SetVisibility.*ShowCrosshairState@/);

  const graph = readScript(hud.file, 'ExecuteUbergraph_PlayerHUD2').statements;
  const spin = one(graph, s => /^JumpIfNot.*bIsCrosshairSpinning@PlayerHUD2_C/.test(s.desc));
  const spinning = op(spin.bytes.subarray(5), 9);
  const current = one(statements, s => /^LetObj.*GetCurrentWeapon#/.test(s.desc));
  const readWeapon = op(current.bytes.subarray(18),
    statements[statements.indexOf(current) + 1].address - current.address - 10);
  assert.equal(readWeapon.bytes[0], 0x19);
  const imp = name => importIndex(hud.meta, name);
  const sword = sequence(token(0x2e), op(i32(imp('BP_Sword_C')), 8), readWeapon);
  const equipped = sequence(token(0x68), op(i32(imp('IsValid')), 8), sword, token(0x16));

  // Reuse the HUD's own enemy tint. The class has two SetColorAndOpacity
  // imports (Image and UserWidget), so take the precise one from this call.
  const fade = readScript(hud.file, 'UpdateCrosshairFade').statements;
  const color = one(fade, s => /WBCrosshair@.*SetColorAndOpacity.*Value=0\.005\), FloatConst\(Value=0\), FloatConst\(Value=1\)/.test(s.desc));
  const red = op(color.bytes, fade[fade.indexOf(color) + 1].address - color.address);
  const setter = Number(color.desc.match(/SetColorAndOpacity#(-\d+)/)[1]);
  const outer = hud.head.readInt32LE(hud.layout.importStart + (-setter - 1) * 28 + 16);
  assert.equal(outer, imp('UserWidget'));
  const depInserts = [];
  addDeps(hud, getExport(hud, visibility).record,
    [imp('BP_Sword_C'), setter, outer, imp('LinearColor')], depInserts);

  // Insert after the ADS test. The earlier SwitchValue encoding and all of
  // its absolute case offsets are before this insertion and remain intact.
  const growth = 5 + spinning.size + 5 + equipped.size + red.size + 5;
  const reject = condition => sequence(token(7), op(i32(hide.address + growth)), condition);
  const extra = sequence(reject(spinning), reject(equipped), red, token(6), op(i32(show.address + growth)));
  assert.equal(extra.size, growth);
  const body = statements.flatMap(s => {
    const bytes = Buffer.from(s.bytes);
    if ([6, 7, 0x4c].includes(bytes[0])) {
      const target = at(bytes.readInt32LE(1));
      if (target.address >= hide.address) bytes.writeInt32LE(target.address + growth, 1);
    }
    for (const [, target] of s.desc.matchAll(/(?:EndGotoOffset|NextOffset|SkipOffsetConst\(Value)=(\d+)/g)) {
      assert(Number(target) < hide.address);
    }
    return s === gate ? [bytes, extra.bytes] : [bytes];
  });
  const data = concat(...body);
  const edit = { start: script.start - 8, end: script.start + script.size,
    bytes: concat(i32(script.memory + growth, data.length), data) };
  return rewrite(hud, { names: hud.meta.Names, depInserts, edits: [edit] });
}

function verifySwordReticle(file) {
  const { statements } = readScript(file, visibility);
  const ads = one(statements, s => /^JumpIfNot.*CallFunc_IsCheatAllWeaponsADS_ReturnValue@/.test(s.desc));
  const [spin, equipped, color, resume, hide, pop, show] = statements.slice(statements.indexOf(ads) + 1);
  assert.match(spin.desc, /^JumpIfNot.*bIsCrosshairSpinning@PlayerHUD2_C/);
  assert.match(equipped.desc, /^JumpIfNot.*IsValid#.*DynamicCast.*Player@PlayerHUD2_C.*GetCurrentWeapon#/);
  const meta = JSON.parse(inspect(file, '^Default__', '--meta'));
  assert(equipped.bytes.includes(concat(token(0x2e).bytes, i32(importIndex(meta, 'BP_Sword_C')))));
  assert.match(color.desc, /WBCrosshair@.*SetColorAndOpacity.*Value=0\.005/);
  assert.match(hide.desc, /WBCrosshair@.*SetVisibility.*ByteConst\(Value=1\)/);
  assert.equal(pop.desc, 'PopExecutionFlow');
  assert.match(show.desc, /WBCrosshair@.*SetVisibility.*ShowCrosshairState@/);
  for (const branch of [spin, equipped]) assert.equal(branch.bytes.readInt32LE(1), hide.address);
  for (const branch of [ads, resume]) assert.equal(branch.bytes.readInt32LE(1), show.address);
  for (const s of statements.filter(s => [6, 7, 0x4c].includes(s.bytes[0]))) {
    assert(statements.some(t => t.address === s.bytes.readInt32LE(1)));
  }
  assert.equal(statements[0].bytes.readInt32LE(1), statements.at(-2).address);
}

function applySwordChargeClock(stock, entries, scratch, rates) {
  const current = { entries, get: name => entries.get(name) };
  const asset = loadAsset(swordPath, stock, current);
  const target = getExport(asset, swordDefaults);
  const data = Buffer.from(asset.body.subarray(target.offset, target.offset + target.size));
  const names = [...asset.meta.Names];
  assert(names.includes(windupFactor) && names.includes('FloatProperty'));
  const tag = concat(i32(names.indexOf(windupFactor), 0, names.indexOf('FloatProperty'), 0, 4, 0), Buffer.from([0]));
  const at = data.indexOf(tag);
  assert(at >= 0 && data.lastIndexOf(tag) === at, windupFactor);
  const valueAt = at + tag.length;
  assert.equal(data.readFloatLE(valueAt), stockWindupFactor, windupFactor);

  // The weapon accumulates world delta. Its native local-player Focus branch
  // applies this factor before checking either of the sword's stock thresholds.
  const factor = Math.fround(rates.player / rates.world);
  data.writeFloatLE(factor, valueAt);
  const edit = replaceExport(asset, swordDefaults, data);
  const imports = [], depInserts = [], edits = [edit];
  if (rates.world !== rates.player) edits.push(patchStabTimer(asset));
  if (rates.world < rates.player) edits.push(...patchHonePolling(asset, names, imports, depInserts, rates));
  const pair = rewrite(asset, { names, edits, imports, depInserts });
  for (const [extension, bytes] of [['.uasset', pair[0]], ['.uexp', pair[1]]]) {
    entries.set(swordPath + extension, bytes);
    write(scratch, swordPath + extension, bytes);
  }
  const report = inspect(path.join(scratch, swordPath), '^' + swordDefaults + '$', '--properties');
  const value = report.match(/^  SlowMoWindupFactor: (\S+) \(FloatProperty\)$/m);
  assert(value && Math.fround(Number(value[1])) === factor, windupFactor);
  assert.match(report, /^  SwordChargeDuration: 0\.2 \(FloatProperty\)$/m);
  assert.match(report, /^  RequiredWindupDuration: 0\.3 \(FloatProperty\)$/m);
  assert.match(report, /^  bReleaseTriggerToFire: True \(BoolProperty\)$/m);
  verifyStabTimer(path.join(scratch, swordPath), rates);
  if (rates.world < rates.player) verifyHonePolling(path.join(scratch, swordPath), rates);

  const [hudHead, hudBody] = patchSwordReticle(loadAsset(hudPath, stock, current));
  for (const [ext, bytes] of [['.uasset', hudHead], ['.uexp', hudBody]]) {
    entries.set(hudPath + ext, bytes);
    write(scratch, hudPath + ext, bytes);
  }
  verifySwordReticle(path.join(scratch, hudPath));
}

function patchSwordHoningTime(asset, rates, depInserts) {
  const event = 'InitiateSwordHoningAttackMovement';
  const script = readScript(asset.file, event);
  const { statements } = script;
  const timing = one(statements, statement => statement.desc.startsWith('Let(Property=[SwordHoning_TravelSpeed@'));
  assert.match(timing.desc, /Assignment=LocalVariable.*MapRangeClamped/);
  assert.equal(timing.bytes.length, 51);
  assert(!statements.some(statement => /ComputedJump|SwitchValue|SkipOffsetConst/.test(statement.desc)), event);
  const imp = name => importIndex(asset.meta, name);
  const call = (opcode, name, ...args) =>
    sequence(token(opcode), op(i32(imp(name)), 8), ...args, token(0x16));
  const rate = call(0x68, 'SelectFloat', f32(rates.world / rates.player), f32(1),
    call(0x1c, 'GetIsSlowMoActive'));
  const target = op(timing.bytes.subarray(0, 34), 18);
  const value = op(timing.bytes.subarray(34), 9);
  // The same duration drives the world-timed lunge and its delayed hit.
  const replacement = sequence(target, call(0x68, 'Multiply_FloatFloat', value, rate));
  const targets = new Map();
  let address = 0;
  const code = statements.map((statement, index) => {
    targets.set(statement.address, address);
    const size = (statements[index + 1]?.address ?? script.memory) - statement.address;
    const part = statement === timing ? replacement : op(Buffer.from(statement.bytes), size);
    address += part.size;
    return part;
  });
  for (const part of code) {
    if (![0x06, 0x07, 0x4c].includes(part.bytes[0])) continue;
    const destination = targets.get(part.bytes.readInt32LE(1));
    assert(destination !== undefined, event);
    part.bytes.writeInt32LE(destination, 1);
  }
  addDeps(asset, getExport(asset, event).record,
    ['GetIsSlowMoActive', 'SelectFloat', 'Multiply_FloatFloat'].map(imp), depInserts);
  const result = sequence(...code);
  return { start: script.start - 8, end: script.start + script.size,
    bytes: concat(i32(result.size, result.bytes.length), result.bytes) };
}

// The lunge tracks completed distance as an alpha. Only the denominator
// for subsequent world-delta steps needs to change; retain that alpha,
// the current target, and the stock cancellation and completion paths.
function patchLiveSword(asset, rates) {
  if (rates.world === rates.player) return [asset.head, asset.body];
  const names = asset.meta.Names;
  const owner = asset.layout.exports.indexOf(getExport(asset, 'PlayerBP_C')) + 1;
  const active = instance(field(names.indexOf('SwordHoning_IsActive'), owner));
  const travel = field(names.indexOf('SwordHoning_TravelSpeed'), owner);
  const multiply = importIndex(asset.meta, 'Multiply_FloatFloat');
  const depInserts = [];
  const edits = focusEvents.map(([event, entering]) => {
    const { start, size, memory, statements } = readScript(asset.file, event);
    const at = one(statements, s => /^LocalFinalFunction\(StackNode=ExecuteUbergraph_PlayerBP/.test(s.desc));
    const scale = entering ? rates.world / rates.player : rates.player / rates.world;
    const converted = sequence(token(0x68), op(i32(multiply), 8), instance(travel), f32(scale), token(0x16));
    const set = letFloat(travel, instance(travel), converted);
    const block = sequence(token(7), op(i32(at.address + 5 + active.size + set.size)), active, set);
    const body = concat(asset.body.subarray(start, at.offset), block.bytes, asset.body.subarray(at.offset, start + size));
    addDeps(asset, getExport(asset, event).record, [multiply], depInserts);
    return { start: start - 8, end: start + size, bytes: concat(i32(memory + block.size, body.length), body) };
  });
  return rewrite(asset, { names, edits, depInserts });
}

function verifyLiveSword(file, rates) {
  for (const [event, entering] of focusEvents) {
    const { statements } = readScript(file, event);
    const writes = statements.filter(s => s.desc.startsWith('Let(Property=[SwordHoning_TravelSpeed@'));
    assert.equal(writes.length, Number(rates.world !== rates.player));
    if (!writes.length) continue;
    const i = statements.indexOf(writes[0]);
    const guard = statements[i - 1];
    assert.match(guard.desc, /^JumpIfNot.*InstanceVariable.*SwordHoning_IsActive@PlayerBP_C#/);
    assert.equal(guard.bytes.readInt32LE(1), statements[i + 1].address);
    assert.match(writes[0].desc, /Multiply_FloatFloat#.*SwordHoning_TravelSpeed@PlayerBP_C#/);
    const scale = entering ? rates.world / rates.player : rates.player / rates.world;
    assert(writes[0].bytes.subarray(-6, -1).equals(f32(scale).bytes));
    assert(!statements.some(s => s.desc.startsWith('Let(Property=[SwordHoning_TravelAlpha@')));
    assert(statements.slice(i + 1).some(s => /^LocalFinalFunction\(StackNode=ExecuteUbergraph_PlayerBP/.test(s.desc)));
  }
}

module.exports = { applySwordChargeClock, patchSwordHoningTime, patchLiveSword, verifyLiveSword };
