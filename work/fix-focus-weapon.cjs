'use strict';

const assert = require('node:assert/strict');
const { concat, i32, f32, op, sequence, token, field, instance, letFloat,
  importIndex, playerExpressions, one, readScript } = require('./upgrade-reload.cjs');
const { getExport, getProperty, replaceExport, addDeps, ensureFunctionImport, rewrite } =
  require('./upgrade-cheat-persistence.cjs');

const graph = 'ExecuteUbergraph_BaseWeaponBP';
const weapon = 'BaseWeaponBP_C';
const poll = 'WeaponRetractPoll';
const beam = 'Update Flashlight Retract';
const flag = 'ModPlayerEffectsFocused';
const wait = 'ModRetractSecondsLeft';
const hot = 'OnComponentDeactivated_CheckIfStillHot';
const timers = ['SpawnCasingParticleMesh1p2', 'SpawnCasingParticle', 'SpawnBarrelSmokeTrails', hot];

const self = token(0x17);
const call = (type, index, ...params) => sequence(token(type), op(i32(index), 8), ...params, token(0x16));
const str = text => op(Buffer.from('\x1f' + text + '\0', 'ascii'));
const jump = target => sequence(token(6), op(i32(target)));
const guard = (at, test, code) =>
  sequence(token(7), op(i32(at + 5 + test.size + code.size)), test, code);
const assign = (property, value) => letFloat(property, instance(property), value);
const statement = (script, address) => one(script.statements, s => s.address === address);
const scriptEdit = (script, code) => ({ start: script.start - 8, end: script.start + script.size,
  bytes: concat(i32(code.size, code.bytes.length), code.bytes) });
const classId = (asset, label) => asset.layout.exports.indexOf(getExport(asset, label)) + 1;

function beforeReturn(asset, event, create) {
  const script = readScript(asset.file, event);
  const ret = one(script.statements, s => s.desc === 'Return(ReturnExpression=Nothing)');
  assert.equal(ret.address + 3, script.memory);
  return scriptEdit(script, sequence(op(asset.body.subarray(script.start, ret.offset), ret.address),
    create(ret.address), token(4), token(11), token(0x53)));
}

// The actual camera light is on PlayerBP. The weapon's separate 3P beam mesh
// and scripted map / Whisperer flicker are intentionally left alone.
function patchWeaponPlayer(asset, rates) {
  const script = readScript(asset.file, beam);
  const imp = name => importIndex(asset.meta, name);
  const actor = imp('Actor');
  const dt = call(0x68, imp('GetWorldDeltaSeconds'), self);
  const custom = instance(field(asset.meta.Names.indexOf('CustomTimeDilation'), actor));
  const scaled = call(0x68, imp('Multiply_FloatFloat'), dt, custom);
  const active = call(0x1c, imp('GetIsSlowMoActive'));
  const effective = call(0x68, imp('SelectFloat'), scaled, dt, active);
  const changes = script.statements.filter(s => s.desc.includes('StackNode=GetWorldDeltaSeconds#'));
  assert.deepEqual(changes.map(s => s.address), [0x176, 0x193]);
  assert(!script.statements.some(s => /Jump|ExecutionFlow|SwitchValue|SkipOffset/.test(s.desc)));
  const code = sequence(...script.statements.map((s, i) => {
    const size = (script.statements[i + 1]?.address ?? script.memory) - s.address;
    if (!changes.includes(s)) return op(s.bytes, size);
    assert(s.bytes.subarray(-dt.bytes.length).equals(dt.bytes));
    return sequence(op(s.bytes.subarray(0, -dt.bytes.length), size - dt.size), effective);
  }));
  const depInserts = [];
  addDeps(asset, getExport(asset, beam).record,
    ['Actor', 'Multiply_FloatFloat', 'SelectFloat', 'GetIsSlowMoActive'].map(imp), depInserts);
  return rewrite(asset, { names: asset.meta.Names, edits: [scriptEdit(script, code)], depInserts });
}

function verifyWeaponPlayer(file, rates) {
  const { statements } = readScript(file, beam);
  assert.equal(statements.filter(s => /SelectFloat.*GetWorldDeltaSeconds.*CustomTimeDilation@Actor.*GetIsSlowMoActive/.test(s.desc)).length, 2);
  assert.equal(statements.filter(s => /StackNode=FInterpTo#.*GetWorldDeltaSeconds.*Value=15/.test(s.desc)).length, 2);
  assert(statements.some(s => /Flashlight@BasePlayer.*K2_SetRelativeLocation/.test(s.desc)));
}

function extendWeapon(asset, names, owner) {
  const klass = getExport(asset, weapon);
  const data = Buffer.from(asset.body.subarray(klass.offset, klass.offset + klass.size));
  // The reload patch adds one child function at the end of the original exports.
  const children = i32(owner, ...Array.from({ length: owner - 1 }, (_, i) => owner - 1 - i), asset.meta.ExportCount);
  const start = data.indexOf(children);
  assert(start >= 0 && data.lastIndexOf(children) === start);
  const at = start + children.length;
  const fields = [flag, wait].map(label => {
    assert(!names.includes(label));
    const property = getProperty(asset, weapon, 'FloatProperty', 'SpeedUpRateModulated', 47);
    property.writeInt32LE(names.length, 8);
    property.writeBigUInt64LE(0x2000n, 28);
    names.push(label);
    return property;
  });
  data.writeInt32LE(data.readInt32LE(at) + fields.length, at);
  return replaceExport(asset, weapon, concat(data.subarray(0, at + 4), ...fields, data.subarray(at + 4)));
}

// Several other events enter this graph by fixed VM addresses. Leave every
// entry and latent continuation intact, branching out only for the chosen reads.
function redirectedGraph(asset, changes) {
  const script = readScript(asset.file, graph);
  const last = script.statements.at(-1);
  assert.equal(last.desc, 'EndOfScript');
  assert.equal(script.statements.at(-2).desc, 'Return(ReturnExpression=Nothing)');
  let address = last.address;
  const blocks = [], body = [];
  for (const [i, s] of script.statements.slice(0, -1).entries()) {
    const next = script.statements[i + 1].address;
    const width = next - s.address;
    const original = op(s.bytes, width);
    const replace = changes.get(s.address);
    if (!replace) { body.push(original); continue; }
    const part = replace(original, s.desc, address);
    const extra = sequence(part, jump(next));
    assert(width >= 5);
    body.push(sequence(jump(address), op(Buffer.alloc(width - 5, 0x0b))));
    blocks.push(extra);
    address += extra.size;
  }
  assert.equal(changes.size, blocks.length);
  return scriptEdit(script, sequence(...body, ...blocks, token(0x53)));
}

function patchWeaponClocks(asset, rates) {
  const names = [...asset.meta.Names], depInserts = [], imports = [];
  const owner = classId(asset, weapon);
  const edits = [extendWeapon(asset, names, owner)];
  const imp = name => importIndex(asset.meta, name);
  const member = name => {
    assert(names.includes(name), name);
    return field(names.indexOf(name), owner);
  };
  const math = (name, ...args) => call(0x68, imp(name), ...args);
  const mul = (a, b) => math('Multiply_FloatFloat', a, b);
  const sub = (a, b) => math('Subtract_FloatFloat', a, b);
  const not = x => math('Not_PreBool', x);
  const le = (a, b) => math('LessEqual_FloatFloat', a, b);
  const focused = member(flag), left = member(wait), shot = member('LastShotTime');
  const isActive = math('GreaterEqual_FloatFloat', instance(focused), f32(0.5));
  const delta = math('GetWorldDeltaSeconds', self);
  const playerDelta = math('FClamp', mul(delta, f32(rates.player / rates.world)), f32(0), f32(0.1 * rates.player));
  const timeScale = math('SelectFloat', f32(rates.world / rates.player), f32(1), isActive);
  const current = playerExpressions(imp);
  const running = ensureFunctionImport(asset, names, imports, 'K2_IsTimerActive', 'K2_SetTimer');
  const remaining = ensureFunctionImport(asset, names, imports, 'K2_GetTimerRemainingTime', 'K2_SetTimer');
  const timerActive = label => call(0x68, running, self, str(label));
  const deps = (event, list) => addDeps(asset, getExport(asset, event).record,
    [...new Set(list.map(item => typeof item === 'string' ? imp(item) : item))], depInserts);

  // Only rescale one-shot timers. Rebase just the remaining portion on entry,
  // exit and drop so a queued effect cannot retain the previous time scale.
  const transition = (at, entering) => {
    const ratio = f32(entering ? rates.world / rates.player : rates.player / rates.world);
    const condition = entering ? not(isActive) : isActive;
    let cursor = at + 5 + condition.size;
    const pending = timers.map(label => {
      const seconds = call(0x68, remaining, self, str(label));
      const reset = math('K2_SetTimer', self, str(label), mul(seconds, ratio), token(0x28), f32(0), f32(0));
      const rebase = guard(cursor, timerActive(label), reset);
      cursor += rebase.size;
      return rebase;
    });
    return guard(at, condition, sequence(...pending, assign(focused, f32(entering ? 1 : 0)), assign(left, f32(0))));
  };
  const common = [running, remaining, 'Multiply_FloatFloat', 'GreaterEqual_FloatFloat', 'K2_SetTimer'];
  edits.push(beforeReturn(asset, 'BPOnWeaponDrop', at => transition(at, false)));
  deps('BPOnWeaponDrop', common);

  // Native polling rearms a recurring 0.02 / 0.1 s timer. Supplement it on
  // the player clock while active instead of leaving a tiny looping interval
  // in the world timer manager when Focus ends. Keep its stock lifetime.
  const interval = statement(readScript(asset.file, poll), 0x136);
  assert.match(interval.desc, /SelectFloat.*Value=0.02.*Value=0.1.*DoFasterPolling/);
  const selected = op(interval.bytes.subarray(17, 34), 9);
  assert.equal(selected.bytes[0], 0);
  edits.push(beforeReturn(asset, poll, () => assign(left, selected)));
  edits.push(beforeReturn(asset, 'ReceiveTick', at => {
    const activeAt = at + 5 + current.isPlayer.size + 5 + current.focusActive.size;
    const enter = transition(activeAt, true);
    const enabled = math('BooleanAND', instance(member('IsEquipped')), timerActive(poll));
    const subtract = assign(left, sub(instance(left), playerDelta));
    const invoke = sequence(token(0x45), op(i32(names.indexOf(poll), 0), 12), token(0x16));
    const pollAt = activeAt + enter.size;
    const doPoll = guard(pollAt + 5 + enabled.size + subtract.size, le(instance(left), f32(0)), invoke);
    const supplement = rates.player > rates.world ? guard(pollAt, enabled, sequence(subtract, doPoll)) : sequence();
    const exitAt = pollAt + supplement.size + 5;
    const leave = transition(exitAt, false);
    const skip = check => sequence(token(7), op(i32(exitAt)), check);
    return sequence(skip(current.isPlayer), skip(current.focusActive), enter, supplement, jump(exitAt + leave.size), leave);
  }));
  deps('ReceiveTick', [...common, 'BasePlayer', 'IsValid', 'GetOwner', 'GetIsSlowMoActive', 'GetWorldDeltaSeconds',
    'FClamp', 'BooleanAND', 'Not_PreBool', 'Subtract_FloatFloat', 'LessEqual_FloatFloat']);

  const changes = new Map();
  // LastShotTime belongs to the Blueprint's heat effect. Adjust its age only
  // during the 0.1 s hold. Gameplay fire deadlines and world particles stay stock.
  changes.set(0x1a86, (raw, desc, at) => {
    assert.match(desc, /StackNode=GetTimeSeconds#/);
    const recent = le(sub(math('GetTimeSeconds', self), instance(shot)), f32(0.1));
    const balance = assign(shot, sub(instance(shot), sub(playerDelta, delta)));
    return sequence(guard(at, isActive, guard(at + 5 + isActive.size, recent, balance)), raw);
  });
  changes.set(0x1afd, (raw, desc) => {
    assert.match(desc, /StackNode=GetWorldDeltaSeconds#/);
    assert(raw.bytes.subarray(-delta.bytes.length).equals(delta.bytes));
    return sequence(op(raw.bytes.subarray(0, -delta.bytes.length), raw.size - delta.size),
      math('SelectFloat', playerDelta, delta, isActive));
  });
  // Preserve stock ammo/hand/hostage selections (including disabled ejection)
  // and scale both the delay and random variance of the smoke trail.
  for (const [i, address] of [0x1df3, 0x1f0b, 0x4381, 0x43de].entries()) {
    changes.set(address, (raw, desc) => {
      if (i < 3) assert(desc.includes('StringConst(Value="' + timers[i] + '")'));
      else assert.match(desc, /K2_SetTimerDelegate.*Value=2/);
      const delay = i < 2 ? op(raw.bytes.subarray(-29, -12), 9) : f32(i === 2 ? 1.25 : 2);
      const variance = f32(i === 2 ? 0.5 : 0);
      const tail = sequence(delay, token(0x28), f32(0), variance, token(0x16));
      assert(raw.bytes.subarray(-tail.bytes.length).equals(tail.bytes));
      return sequence(op(raw.bytes.subarray(0, -tail.bytes.length), raw.size - tail.size),
        mul(delay, timeScale), token(0x28), f32(0), i === 2 ? mul(variance, timeScale) : variance, token(0x16));
    });
  }
  edits.push(redirectedGraph(asset, changes));
  deps(graph, ['GetTimeSeconds', 'GetWorldDeltaSeconds', 'Multiply_FloatFloat', 'Subtract_FloatFloat',
    'LessEqual_FloatFloat', 'GreaterEqual_FloatFloat', 'SelectFloat', 'FClamp']);
  return rewrite(asset, { names, edits, imports, depInserts });
}

function verifyWeaponClocks(file, rates) {
  for (const event of [graph, 'BPOnWeaponDrop', poll, 'ReceiveTick']) {
    const script = readScript(file, event);
    const { statements } = script;
    const labels = new Set(statements.map(s => s.address));
    for (const s of statements.filter(s => [6, 7, 0x4c].includes(s.bytes[0]))) {
      assert(labels.has(s.bytes.readInt32LE(1)), event + ' ' + s.desc);
    }
    if (event === graph) {
      for (const site of [0x1a86, 0x1afd, 0x1df3, 0x1f0b, 0x4381, 0x43de]) {
        assert.equal(statement(script, site).bytes[0], 6);
      }
      assert(statements.some(s => /LastShotTime@.*Subtract_FloatFloat/.test(s.desc)));
      for (const site of [0x1df3, 0x1f0b, 0x4381, 0x43de]) {
        const action = statement(script, statement(script, site).bytes.readInt32LE(1));
        assert.match(action.desc, /K2_SetTimer.*Multiply_FloatFloat.*SelectFloat/);
        assert(action.bytes.includes(f32(rates.world / rates.player).bytes));
      }
    } else if (event === poll) {
      assert.match(statements.at(-3).desc, /ModRetractSecondsLeft.*SelectFloat/);
    } else {
      const transitions = statements.filter(s => s.desc.includes('StackNode=K2_GetTimerRemainingTime#'));
      assert.equal(transitions.length, event === 'ReceiveTick' ? 8 : 4);
      for (const label of timers) assert(transitions.some(s => s.desc.includes('Value="' + label + '"')));
      for (const update of transitions) assert.match(update.desc, /K2_SetTimer.*False/);
      if (event === 'ReceiveTick') {
        assert(statements.some(s => s.desc.includes('GetIsSlowMoActive')));
        if (rates.player > rates.world) assert(statements.some(s => s.desc.includes('VirtualFunctionName=WeaponRetractPoll')));
      }
    }
  }
}

module.exports = { patchWeaponClocks, verifyWeaponClocks, patchWeaponPlayer, verifyWeaponPlayer };
