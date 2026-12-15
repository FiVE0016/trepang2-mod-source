'use strict';

const assert = require('node:assert/strict');
const { concat, f32, field, i32, importIndex, instance, letFloat, one, op, readScript, sequence, token } =
  require('./upgrade-reload.cjs');
const { addDeps, ensureFunctionImport, getExport, rewrite } = require('./upgrade-cheat-persistence.cjs');
const { addPrivateFloats } = require('./upgrade-focus-animation.cjs');

const player = 'PlayerBP_C';
const graph = 'ExecuteUbergraph_PlayerBP';
const notice = 'OnFullyDetectedByEnemy';
const resume = 'EnableNewStealthIndicators';
const delta = 'ModFeedbackDelta';
const warning = 'ModFocusWarningDelta';
const cooldown = 'ModStealthIndicatorRemaining';
const transfer = 'K2_GetTimerRemainingTime';
const meterRate = 0.35; // Matches the Focus meter compensation in upgrade-focus.cjs.
const transitions = [
  [graph, 'InvisLerpedWeight', 'FInterpTo', 8, delta],
  ['UpdatePP', 'InvisPP', 'FInterpTo', 8, delta],
  ['UpdatePP', 'LowHealthPP', 'FInterpTo_Constant', 3, delta],
  ['UpdatePP', 'SlowMoPostProcess', 'FInterpTo', 8, delta],
  ['UpdatePP', 'SlowMoLowPP', 'FInterpTo_Constant', 5, warning],
];
const call = (kind, index, ...args) => sequence(token(kind), op(i32(index), 8), ...args, token(0x16));
const set = (member, value) => letFloat(member, instance(member), value);
const guard = (at, test, body) => sequence(token(7), op(i32(at + 5 + test.size + body.size)), test, body);
const encode = (script, code) => ({ start: script.start - 8, end: script.start + script.size,
  bytes: concat(i32(code.size, code.bytes.length), code.bytes) });

function findTransition(statements, target, fn, speed) {
  const statement = one(statements, s => s.desc.includes('StackNode=' + fn + '#') &&
    s.desc.includes('[' + target + '@' + player + '#'));
  assert(statement.bytes.subarray(-6, -1).equals(f32(speed).bytes), target);
  assert.equal(statement.bytes.at(-1), 0x16);
  return statement;
}

function transitionEdits(asset, member) {
  const methods = new Map();
  return transitions.map(([method, target, fn, speed, clock]) => {
    if (!methods.has(method)) methods.set(method, readScript(asset.file, method).statements);
    const s = findTransition(methods.get(method), target, fn, speed);
    assert.match(s.desc, /LocalVariable\(Variable=\[CallFunc_GetWorldDeltaSeconds_ReturnValue(?:_\d+)?@/);
    // Only replace the DeltaTime argument, preserving all interpolation targets,
    // speeds, control flow and unrelated uses of the generated world-time locals.
    const bytes = instance(member(clock)).bytes;
    const at = s.bytes.length - 6 - bytes.length;
    assert.equal(s.bytes[at], 0);
    assert.equal(asset.meta.Names[s.bytes.readInt32LE(at + 5)], 'CallFunc_GetWorldDeltaSeconds_ReturnValue');
    return { start: s.offset + at, end: s.offset + at + bytes.length, bytes };
  });
}

function patchFeedback(asset, rates) {
  assert(rates.player > 0 && rates.world > 0);
  const names = [...asset.meta.Names];
  const imports = [], depInserts = [];
  const { owner, edit } = addPrivateFloats(asset, names, player, 'InvisLerpedWeight', [delta, warning, cooldown]);
  const index = label => {
    const i = names.indexOf(label);
    assert(i >= 0, label);
    return i;
  };
  const member = label => field(index(label), owner);
  const deps = new Set();
  const use = name => {
    const id = importIndex(asset.meta, name);
    deps.add(id);
    return id;
  };
  const math = (name, ...args) => call(0x68, use(name), ...args);
  const and = (a, b) => math('BooleanAND', a, b);
  const not = a => math('Not_PreBool', a);
  const positive = a => math('Greater_FloatFloat', a, f32(0));
  const tick = getExport(asset, 'ReceiveTick');
  const script = readScript(asset.file, 'ReceiveTick');
  const event = one(script.statements, s => s.desc.startsWith('LocalFinalFunction(StackNode=' + graph + '#'));
  const actor = sequence(token(0), field(index('DeltaSeconds'), asset.layout.exports.indexOf(tick) + 1));
  const self = token(0x17);
  const focused = call(0x1c, use('GetIsSlowMoActive'));
  const waiting = instance(member('ModFocusClockPending'));
  const frame = member(delta);
  const remaining = member(cooldown);
  // The active actor tick already includes the configured player/world ratio.
  // Don't scale the frame in which Focus changes before actor dilation is set.
  const elapsed = set(frame, math('SelectFloat', actor, math('GetWorldDeltaSeconds', self), focused));
  const meter = set(member(warning), math('SelectFloat',
    math('Multiply_FloatFloat', actor, f32(meterRate / rates.player)),
    instance(frame), and(focused, not(positive(waiting)))));

  const detected = readScript(asset.file, notice);
  const [disable, timer, ret, end] = detected.statements;
  assert.equal(detected.statements.length, 4);
  assert.match(disable.desc, /^LocalVirtualFunction.*DisableNewStealthIndicators/);
  assert.match(timer.desc, /StackNode=K2_SetTimer.*"EnableNewStealthIndicators".*FloatConst\(Value=3\), False/);
  assert.equal(ret.desc, 'Return(ReturnExpression=Nothing)');
  // Repeated detections restart the native timer. Forget any previous transfer.
  const reset = encode(detected, sequence(op(concat(disable.bytes, timer.bytes), ret.address),
    set(remaining, f32(0)), op(concat(ret.bytes, end.bytes), 3)));

  // Preserve the native three-second timer when the player stays out of Focus.
  // If it overlaps Focus, continue its remaining interval on the player's clock
  // across all later transitions. Only the notification gate changes, never AI.
  const getRemaining = ensureFunctionImport(asset, names, imports, transfer, 'K2_ClearTimer');
  deps.add(getRemaining);
  const key = op(Buffer.from('\x1f' + resume + '\0', 'ascii'));
  assert(timer.bytes.includes(key.bytes));
  const lookup = set(remaining, call(0x68, getRemaining, self, key));
  const clear = math('K2_ClearTimer', self, key);
  const running = positive(instance(remaining));
  const shouldTransfer = and(focused, and(not(instance(member('AllowNewStealthIndicators'))), not(running)));
  const start = event.address + elapsed.size + meter.size;
  const takeOver = guard(start, shouldTransfer, sequence(lookup,
    guard(start + 5 + shouldTransfer.size + lookup.size, running, clear)));
  const step = set(remaining, math('FClamp', math('Subtract_FloatFloat', instance(remaining), instance(frame)),
    f32(0), f32(3)));
  const enable = sequence(token(0x45), op(i32(index(resume), 0), 12), token(0x16));
  const updateAt = start + takeOver.size;
  const update = guard(updateAt, running, sequence(step,
    guard(updateAt + 5 + running.size + step.size, not(running), enable)));
  const beforeGraph = sequence(elapsed, meter, takeOver, update);
  assert(!script.statements.some(s => /ComputedJump|SwitchValue|SkipOffsetConst/.test(s.desc)));
  const parts = script.statements.flatMap((s, i) => {
    const bytes = Buffer.from(s.bytes);
    if ([6, 7, 0x4c].includes(bytes[0])) {
      const dest = bytes.readInt32LE(1);
      assert(script.statements.some(t => t.address === dest));
      if (dest > event.address) bytes.writeInt32LE(dest + beforeGraph.size, 1);
    }
    const original = op(bytes, (script.statements[i + 1]?.address ?? script.memory) - s.address);
    return s === event ? [beforeGraph, original] : [original];
  });
  addDeps(asset, tick.record, [...deps], depInserts);
  return rewrite(asset, { names, imports, depInserts,
    edits: [edit, reset, encode(script, sequence(...parts)), ...transitionEdits(asset, member)] });
}

function verifyFeedback(file, rates) {
  const methods = new Map([graph, 'UpdatePP', 'ReceiveTick', notice].map(method =>
    [method, readScript(file, method).statements]));
  for (const [method, target, fn, speed, clock] of transitions) {
    const s = findTransition(methods.get(method), target, fn, speed);
    assert(s.desc.includes('InstanceVariable(Variable=[' + clock + '@' + player + '#'), target);
    assert(!s.desc.includes('GetWorldDeltaSeconds_ReturnValue'), target);
  }
  const tick = methods.get('ReceiveTick');
  const write = field => one(tick, s => s.desc.startsWith('Let(Property=[' + field + '@'));
  assert.match(write(delta).desc, /SelectFloat.*DeltaSeconds@ReceiveTick.*GetWorldDeltaSeconds.*GetIsSlowMoActive/);
  const meter = write(warning);
  assert(meter.bytes.includes(f32(meterRate / rates.player).bytes));
  assert.match(meter.desc, /Multiply_FloatFloat.*DeltaSeconds@ReceiveTick.*ModFeedbackDelta.*GetIsSlowMoActive/);
  const entry = one(tick, s => s.desc.startsWith('LocalFinalFunction(StackNode=' + graph + '#'));
  const countdown = one(tick, s => s.desc.includes('StackNode=' + transfer + '#') &&
    s.desc.includes('EnableNewStealthIndicators'));
  const offset = tick.indexOf(countdown);
  const flow = tick.slice(offset - 1, offset + 8);
  const expected = [/GetIsSlowMoActive.*AllowNewStealthIndicators/, /ModStealthIndicatorRemaining.*K2_GetTimerRemainingTime/,
    /Greater_FloatFloat.*ModStealthIndicatorRemaining/, /K2_ClearTimer.*EnableNewStealthIndicators/,
    /Greater_FloatFloat.*ModStealthIndicatorRemaining/, /FClamp.*Subtract_FloatFloat.*ModFeedbackDelta/,
    /Not_PreBool.*Greater_FloatFloat/, /VirtualFunctionName=EnableNewStealthIndicators/];
  expected.forEach((pattern, i) => assert.match(flow[i].desc, pattern));
  assert.equal(flow[8], entry);
  for (const [from, to] of [[0, 4], [2, 4], [4, 8], [6, 8]]) {
    assert.equal(flow[from].bytes.readInt32LE(1), flow[to].address);
  }
  for (const s of tick.filter(x => [6, 7, 0x4c].includes(x.bytes[0]))) {
    assert(tick.some(t => t.address === s.bytes.readInt32LE(1)));
  }
  const detect = methods.get(notice);
  assert.match(detect[1].desc, /K2_SetTimer.*EnableNewStealthIndicators.*FloatConst\(Value=3\)/);
  assert.match(detect[2].desc, /ModStealthIndicatorRemaining.*FloatConst\(Value=0\)/);
}

module.exports = { patchFeedback, verifyFeedback };
