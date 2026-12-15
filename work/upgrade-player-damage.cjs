'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const { optionText } = require('./cheat-strings.cjs');
const { baseText } = require('./cheat-localization.cjs');
const { concat, i32, op, token, sequence, instance, f32, importIndex, inspect, readScript } = require('./upgrade-reload.cjs');
const { addDeps, ensureFunctionImport, getExport, rewrite } = require('./upgrade-cheat-persistence.cjs');

const damageCheat = 'CPPFPS/Content/UI/SubMenu/Cheats/Categories/Player/Cheat_PlayerTakeDamageScale';
const gameInstance = 'CPPFPS/Content/Blueprint/Game/GameInstanceBP';
const damageCommand = op(Buffer.from('\x1fcheat.PlayerTakeDamageScale\0', 'ascii'));
const damageClass = 'Cheat_PlayerTakeDamageScale_C';
const floatGetter = 'GetConsoleVariableFloatValue';
const stateGetter = 'GetInvulnerableState';
const stateSetter = 'SetInvulnerableState';
const damageLatch = 'ModDamageCheatInvulnerability';
// The stock menu truncates percentages for display. A positive value below 1
// shows 0% and leaves the engine's literal zero available for turning it off.
const minimum = 0.5;
const pointer = i => op(i32(i), 8);
const call = (kind, i, ...args) => sequence(token(kind), pointer(i), ...args, token(0x16));
const ifFalse = (target, test) => sequence(token(0x07), op(i32(target)), test);
const jump = target => sequence(token(0x06), op(i32(target)));

function damageLabels() {
  const { id, display, description } = optionText('DamageTaken');
  return [['DisplayName', baseText(id + '.Name', display)],
    ['Description', baseText(id + '.Description', description)]];
}

function patchDamageRange(asset) {
  const names = asset.meta.Names;
  const { offset, size } = getExport(asset, 'Default__' + damageClass);
  const body = Buffer.from(asset.body);
  const data = body.subarray(offset, offset + size);
  const tag = concat(i32(names.indexOf('SliderMin'), 0, names.indexOf('FloatProperty'), 0, 4, 0), Buffer.from([0]));
  const at = data.indexOf(tag);
  assert(at >= 0 && data.indexOf(tag, at + 1) < 0, 'Player damage slider minimum');
  assert.equal(data.readFloatLE(at + tag.length), 10);
  data.writeFloatLE(minimum, at + tag.length);
  const edits = [];
  for (const [key, text] of damageLabels()) {
    const prefix = i32(names.indexOf(key), 0, names.indexOf('TextProperty'), 0);
    const here = data.indexOf(prefix);
    assert(here >= 0 && here === data.lastIndexOf(prefix), key);
    const start = offset + here + 16;
    const end = offset + here + 25 + body.readInt32LE(start);
    edits.push({ start, end, bytes: concat(i32(text.length), body.subarray(start + 4, start + 9), text) });
  }
  return rewrite({ ...asset, body }, { names, edits });
}

function patchDamageCheatState(asset) {
  const name = 'GetIsCheatActive';
  const script = readScript(asset.file, name);
  const names = [...asset.meta.Names];
  const imports = [];
  const depInserts = [];
  const imp = ref => importIndex(asset.meta, ref);
  const getter = ensureFunctionImport(asset, names, imports, floatGetter, 'GetConsoleVariableBoolValue');
  const refs = [getter];
  const math = (fn, ...args) => {
    const index = imp(fn);
    refs.push(index);
    return call(0x68, index, ...args);
  };
  const findClass = imp(damageClass);
  refs.push(findClass);
  const declarator = script.statements[0];
  assert.match(declarator.desc, /IsValidClass.*LocalVariable\(Variable=\[Cheat@GetIsCheatActive#/);
  const cheat = op(declarator.bytes.subarray(-18, -1), 9);
  assert.equal(cheat.bytes[0], 0x00);
  const selected = math('EqualEqual_ClassClass', cheat, sequence(token(0x20), pointer(findClass)));
  const positiveScale = math('Greater_FloatFloat', call(0x68, getter, damageCommand), f32(0));
  const matches = math('BooleanAND', selected, positiveScale);
  const assignment = script.statements[2];
  assert.match(assignment.desc, /^LetBool.*Assignment=CallMath\(StackNode=GetConsoleVariableBoolValue#/);
  const prefix = op(assignment.bytes.subarray(0, 18), 10);
  const stockCheck = op(assignment.bytes.subarray(18), script.statements[3].address - assignment.address - prefix.size);
  const replacement = sequence(prefix, math('BooleanOR', stockCheck, matches));
  const growth = replacement.size - script.statements[3].address + assignment.address;
  const statements = script.statements.map(s => {
    if (s === assignment) return replacement.bytes;
    if (![0x06, 0x07].includes(s.bytes[0])) {
      assert(!/CodeOffset=|PushingAddress=|ComputedJump|SwitchValue|SkipOffsetConst/.test(s.desc));
      return s.bytes;
    }
    const bytes = Buffer.from(s.bytes);
    const target = bytes.readUInt32LE(1);
    assert(script.statements.some(t => t.address === target));
    if (target > assignment.address) bytes.writeUInt32LE(target + growth, 1);
    return bytes;
  });
  const data = concat(...statements);
  const edits = [{ start: script.start - 8, end: script.start + script.size,
    bytes: concat(i32(script.memory + growth, data.length), data) }];
  addDeps(asset, getExport(asset, name).record, [...new Set(refs)], depInserts);
  return rewrite(asset, { names, edits, imports, depInserts });
}

function damageSync(asset, names, imports, latch, set) {
  const getter = ensureFunctionImport(asset, names, imports, floatGetter, 'GetConsoleVariableBoolValue');
  const readState = ensureFunctionImport(asset, names, imports, stateGetter, 'GetIsInvisActive');
  const writeState = ensureFunctionImport(asset, names, imports, stateSetter, 'SetIsInvisActive');
  const imp = name => importIndex(asset.meta, name);
  const math = (name, ...args) => call(0x68, imp(name), ...args);
  const get = () => call(0x68, getter, damageCommand);
  const state = call(0x1c, readState);
  const setState = active => call(0x1c, writeState, token(active ? 0x27 : 0x28));
  const compare = math('BooleanAND', math('Greater_FloatFloat', get(), f32(0)), math('Less_FloatFloat', get(), f32(1)));
  const own = math('Greater_FloatFloat', instance(latch), f32(0));
  const enable = sequence(setState(true), set(latch, f32(1)));
  const disable = sequence(setState(false), set(latch, f32(0)));
  const notAlreadyActive = math('Not_PreBool', state);
  const code = (address) => {
    const clearing = address + 5 + compare.size + 5 + notAlreadyActive.size + enable.size + 5;
    const end = clearing + 5 + own.size + disable.size;
    return sequence(ifFalse(clearing, compare), ifFalse(end, notAlreadyActive), enable, jump(end), ifFalse(end, own), disable);
  };
  const refs = [getter, readState, writeState, 'BooleanAND', 'Greater_FloatFloat', 'Less_FloatFloat', 'Not_PreBool'];
  return { code, refs };
}

function verifyDamageCheat(tree) {
  const body = fs.readFileSync(path.join(tree, damageCheat + '.uexp'));
  for (const [key, text] of damageLabels()) assert(body.includes(text), key);
  const config = inspect(path.join(tree, damageCheat), '^Default__', '--properties');
  assert.match(config, /^  ConsoleCommand: cheat\.PlayerTakeDamageScale \(StrProperty\)$/m);
  assert.match(config, /^  SliderMin: 0\.5 \(FloatProperty\)$/m);
  assert.match(config, /^  SliderMax: 800 \(FloatProperty\)$/m);
  const gameFile = path.join(tree, gameInstance);
  const game = readScript(gameFile, 'GetIsCheatActive');
  const meta = JSON.parse(inspect(gameFile, '^Default__', '--meta'));
  const check = game.statements.find(s => /Assignment=CallMath\(StackNode=BooleanOR#/.test(s.desc));
  assert(check, 'Player damage cheat activation check');
  assert(check.bytes.includes(concat(Buffer.from([0x20]), i32(importIndex(meta, damageClass)))));
  for (const name of ['GetConsoleVariableBoolValue', 'GetConsoleVariableFloatValue', 'EqualEqual_ClassClass',
    'cheat.PlayerTakeDamageScale']) assert(check.desc.includes(name), name);
  for (const s of game.statements.filter(s => [0x06, 0x07].includes(s.bytes[0]))) {
    assert(game.statements.some(t => t.address === s.bytes.readUInt32LE(1)));
  }
}

module.exports = { damageCheat, damageLatch, damageSync, patchDamageRange, patchDamageCheatState, verifyDamageCheat };
