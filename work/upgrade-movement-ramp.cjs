'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const { readScript, importIndex, one, i32, op, concat, sequence, token, f32, field, instance, letFloat } =
  require('./upgrade-reload.cjs');
const { addDeps, getExport, getProperty, loadAsset, replaceExport, rewrite, write } =
  require('./upgrade-cheat-persistence.cjs');

const playerPath = 'CPPFPS/Content/Blueprint/Player/PlayerBP';
const playerClass = 'PlayerBP_C';
const moveEvent = 'OnMoveUpdate';
const speedField = 'ModMovementSpeedCap';
const directionField = 'ModMovementDirection';
const walk = { stock: 400, start: 200, limit: 1200, acceleration: 500 };
const sprint = { stock: 800, start: 400, limit: 4000, acceleration: 1200 };
const backward = { stock: 200, ratio: 0.5 };
const pointer = index => op(i32(index), 8);
const call = (kind, index, ...args) => sequence(token(kind), pointer(index), ...args, token(0x16));
const context = (object, expression, result) =>
  sequence(token(0x19), object, op(i32(expression.size)), result, expression);
const ifFalse = (address, test) => sequence(token(0x07), op(i32(address)), test);
const guard = (at, test, ...parts) => {
  const body = sequence(...parts);
  return sequence(ifFalse(at + 5 + test.size + body.size, test), body);
};
const set = (member, value) => letFloat(member, instance(member), value);
const ret = sequence(token(0x04), token(0x0b));

function addMovementState(asset, names, klass, owner) {
  const data = Buffer.from(asset.body.subarray(klass.offset, klass.offset + klass.size));
  const children = i32(owner - 1, ...Array.from({ length: owner - 1 }, (_, index) => owner - 1 - index));
  const start = data.indexOf(children);
  assert(start >= 0 && start === data.lastIndexOf(children), playerClass);
  const count = start + children.length;
  const records = [
    [speedField, 'FloatProperty', 'InvisLerpedWeight', 47],
    [directionField, 'StructProperty', 'Vault_StoredVelocity', 51],
  ].map(([name, type, template, size]) => {
    assert(!names.includes(name), name);
    const record = getProperty(asset, playerClass, type, template, size);
    record.writeInt32LE(names.length, 8);
    record.writeBigUInt64LE(0x2000n, 28);
    names.push(name);
    return record;
  });
  data.writeInt32LE(data.readInt32LE(count) + records.length, count);
  return replaceExport(asset, playerClass,
    concat(data.subarray(0, count + 4), ...records, data.subarray(count + 4)));
}

function patchMovementRamp(asset) {
  const names = [...asset.meta.Names];
  const klass = getExport(asset, playerClass);
  const owner = asset.layout.exports.indexOf(klass) + 1;
  const editClass = addMovementState(asset, names, klass, owner);
  const dependencies = new Set();
  const use = label => {
    const index = importIndex(asset.meta, label);
    dependencies.add(index);
    return index;
  };
  const member = (label, outer = owner) => {
    if (!names.includes(label)) names.push(label);
    return field(names.indexOf(label), outer);
  };
  const math = (name, ...args) => call(0x68, use(name), ...args);
  const native = name => call(0x1c, use(name));
  const and = (left, right) => math('BooleanAND', left, right);
  const not = expression => math('Not_PreBool', expression);
  const clamp = (value, low, high) => math('FClamp', value, low, high);
  const select = (sprinting, walking, active) => math('SelectFloat', sprinting, walking, active);
  const multiply = (a, b) => math('Multiply_FloatFloat', a, b);
  const base = use('BaseCharacter');
  const character = use('Character');
  const walkSpeed = member('WalkSpeed', base);
  const sprintSpeed = member('SprintSpeed', base);
  const backwardSpeed = member('BackPedalSpeed', base);
  const cap = member(speedField);
  const direction = member(directionField);
  const component = instance(member('CharacterMovement', character));
  const rawInput = context(component, native('GetLastInputVector'), direction);
  const zero = math('Vector_Zero');
  const hasInput = math('NotEqualExactly_VectorVector', rawInput, zero);
  const heading = math('Normal', rawInput, f32(0.00000001));
  const sprinting = instance(member('bIsSprinting', base));
  const grounded = instance(member('Grounded'));
  const checked = and(math('IsValid', component), and(native('GetIsCharacterAlive'),
    and(instance(member('IsMovementEnabled')), not(native('GetHasAHostage')))));
  const inAction = ['bIsSliding', 'bIsVaulting', 'Dashing', 'bIsCrouched'].map((name, index) =>
    instance(member(name, [base, base, owner, character][index]))).reduce((a, b) => math('BooleanOR', a, b));
  const enabled = and(checked, not(inAction));
  const script = readScript(asset.file, moveEvent);
  const event = getExport(asset, moveEvent);
  const eventIndex = asset.layout.exports.indexOf(event) + 1;
  const delta = sequence(token(0), member('DeltaSeconds', eventIndex));
  const [returning, ending] = script.statements.slice(-2);
  assert.equal(returning.desc, 'Return(ReturnExpression=Nothing)');
  assert.equal(ending.desc, 'EndOfScript');
  assert(!script.statements.slice(0, -2).some(s => [0x04, 0x06, 0x07, 0x4c].includes(s.bytes[0])), moveEvent);
  const original = op(concat(...script.statements.slice(0, -2).map(s => s.bytes)), returning.address);

  const clear = sequence(set(cap, f32(0)), set(direction, zero));
  const vanilla = sequence(set(walkSpeed, f32(walk.stock)), set(sprintSpeed, f32(sprint.stock)),
    set(backwardSpeed, f32(backward.stock)));
  const eligible = guard(original.size, not(enabled), clear, vanilla, ret);
  const airAt = original.size + eligible.size;
  const airborne = not(grounded);
  const air = guard(airAt, airborne, guard(airAt + 5 + airborne.size, not(hasInput), clear), ret);

  // Keep braking and velocity integration in CharacterMovement. Adapt only the
  // caps that the native ground-movement code reads on its next update.
  const sameHeading = math('GreaterEqual_FloatFloat',
    math('Dot_VectorVector', heading, instance(direction)), f32(0.5));
  const continuing = and(hasInput, sameHeading);
  const startSpeed = select(f32(sprint.start), f32(walk.start), sprinting);
  const limit = select(f32(sprint.limit), f32(walk.limit), sprinting);
  const acceleration = select(f32(sprint.acceleration), f32(walk.acceleration), sprinting);
  const elapsed = clamp(delta, f32(0), f32(0.1));
  const current = math('Add_FloatFloat', instance(cap), multiply(elapsed, acceleration));
  const advance = set(cap, select(clamp(current, startSpeed, limit), startSpeed, continuing));
  const remember = set(direction, heading);
  // Make entering and leaving a sprint use the current cap as a starting point.
  // Keep the walk animation threshold below the sprint cap while sprinting.
  const nextWalk = select(f32(walk.stock), instance(cap), sprinting);
  const nextSprint = clamp(instance(cap), f32(sprint.start), f32(sprint.limit));
  const output = sequence(set(walkSpeed, nextWalk), set(sprintSpeed, nextSprint),
    set(backwardSpeed, multiply(instance(walkSpeed), f32(backward.ratio))));
  const code = sequence(original, eligible, air, advance, remember, output, ret, token(0x53));
  const edits = [editClass, { start: script.start - 8, end: script.start + script.size,
    bytes: concat(i32(code.size, code.bytes.length), code.bytes) }];
  const depInserts = [];
  addDeps(asset, event.record, [...dependencies], depInserts);
  return rewrite(asset, { names, edits, depInserts });
}

function applyMovementRamp(stock, entries, scratch) {
  const current = { entries, get: name => entries.get(name) };
  const pair = patchMovementRamp(loadAsset(playerPath, stock, current));
  for (const [ext, bytes] of [['.uasset', pair[0]], ['.uexp', pair[1]]]) {
    entries.set(playerPath + ext, bytes);
    write(scratch, playerPath + ext, bytes);
  }
  const { statements } = readScript(path.join(scratch, playerPath), moveEvent);
  assert(statements.some(s => s.desc.includes('StackNode=ExecuteUbergraph_PlayerBP')));
  assert(statements.some(s => s.desc.includes('Dot_VectorVector') && s.desc.includes(directionField)));
  const cap = one(statements, s => s.desc.startsWith('Let(Property=[' + speedField + '@') &&
    s.desc.includes('SelectFloat'));
  for (const value of [walk.start, sprint.start, walk.limit, sprint.limit, walk.acceleration, sprint.acceleration]) {
    assert(cap.bytes.includes(f32(value).bytes), String(value));
  }
  for (const name of ['WalkSpeed', 'SprintSpeed', 'BackPedalSpeed']) {
    assert(statements.filter(s => s.desc.startsWith('Let(Property=[' + name + '@BaseCharacter')).length === 2, name);
  }
  for (const branch of statements.filter(s => s.bytes[0] === 7)) {
    assert(statements.some(s => s.address === branch.bytes.readInt32LE(1)), moveEvent);
  }
}

module.exports = { applyMovementRamp };
