'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const { concat, field, i32, importIndex, inspect, instance, op, readLayout, readScript, sequence, token } =
  require('./upgrade-reload.cjs');
const { addDeps, ensureFunctionImport, getExport, rewrite } = require('./upgrade-cheat-persistence.cjs');

const armsPath = 'CPPFPS/Content/Character/NPC/Human/Animation/Core/ABP_FPP';
const swordPath = 'CPPFPS/Content/Weapon/Sword/BP_Sword';
const pose = 'a_sword_pose', forward = 'a_sword_dual_forward';
const assetPath = name => 'CPPFPS/Content/Weapon/Sword/' + name;
const packagePath = name => '/Game/Weapon/Sword/' + name;
const update = 'BlueprintUpdateAnimation';
const slots = ['Idle', 'Pose_Inheritance'];
const scale = (a, s) => a.map(x => x * s);
const add = (a, b) => a.map((x, i) => x + b[i]);
const diff = (a, b) => add(a, scale(b, -1));
const dot = (a, b) => a.reduce((s, x, i) => s + x * b[i], 0);
const unit = a => scale(a, 1 / Math.hypot(...a));
const cross = ([a, b, c], [x, y, z]) => [b*z-c*y, c*x-a*z, a*y-b*x];
const inv = ([x, y, z, w]) => [-x, -y, -z, w];
const mul = (a, b) => [...add(add(scale(a.slice(0, 3), b[3]), scale(b.slice(0, 3), a[3])), cross(a, b)),
  a[3] * b[3] - dot(a.slice(0, 3), b)];
const rotate = (q, v) => add(v, scale(cross(q, add(cross(q, v), scale(v, q[3]))), 2));
const turn = (axis, degrees) => {
  const a = degrees * Math.PI / 360;
  return [...scale(axis, Math.sin(a)), Math.cos(a)];
};
const relative = (a, b) => ({ q: mul(inv(a.q), b.q), t: rotate(inv(a.q), diff(b.t, a.t)) });
const compose = (a, b) => ({ q: unit(mul(a.q, b.q)), t: add(a.t, rotate(a.q, b.t)) });
const identity = { q: [0, 0, 0, 1], t: [0, 0, 0] };

// This specific cooked idle has one constant key per channel. Edit those
// keys in place in a private pose. Leave stock animations, time and notifies alone.
function tracks(body) {
  const count = 71;
  const end = body.indexOf('AnimCompress_PerTrackCompression_0\0') - 4;
  const stream = end - body.readInt32LE(body.length - 24);
  const offsets = stream - count * 8, map = offsets - 12 - count * 4;
  assert.equal(body.readInt32LE(body.length - 20), count * 2);
  assert.equal(body.readInt32LE(map - 4), count);
  assert.equal(body.readInt32LE(offsets - 8), end - offsets);
  const ids = Array.from({ length: count }, (_, i) => body.readInt32LE(map + 4 * i));
  function xyz(bone, rotation, value) {
    const id = ids.indexOf(bone);
    assert(id >= 0);
    const offset = body.readInt32LE(offsets + 8 * id + (rotation ? 4 : 0));
    const vector = [0, 0, 0];
    if (offset < 0) { assert(!value); return vector; }
    let at = stream + offset;
    const header = body.readUInt32LE(at), codec = header >>> 28, axes = (header >>> 24) & 7;
    assert.equal(header & 0xffffff, 1);
    assert(codec === 1 || (rotation && codec === 2));
    at += 4;
    for (let i = 0; i < 3; i++) {
      if (axes && !(axes & (1 << i))) {
        if (value) assert(Math.abs(value[i]) < 1e-6);
        continue;
      }
      if (codec === 1) {
        if (value) body.writeFloatLE(value[i], at);
        vector[i] = body.readFloatLE(at);
        at += 4;
      } else {
        if (value) body.writeUInt16LE(Math.round((value[i] + 1) * 32767), at);
        vector[i] = body.readUInt16LE(at) / 32767 - 1;
        at += 2;
      }
    }
    return vector;
  }
  const read = bone => {
    const q = xyz(bone, true);
    q.push(Math.sqrt(Math.max(0, 1 - dot(q, q))));
    return { q: unit(q), t: xyz(bone, false) };
  };
  const write = (bone, q, t) => {
    xyz(bone, true, scale(unit(q), q[3] < 0 ? -1 : 1));
    if (t) xyz(bone, false, t);
  };
  const chain = (...bones) => bones.reduce((parent, bone) => compose(parent, read(bone)), identity);
  return { read, write, chain };
}

// UE4_Mannequin_Skeleton. Mesh1P2 mirrors X, so the same component-space
// hand pose points both tips down the view (+Y), slightly towards the centre.
// Use the blade direction of the game's stab loop, without its lunge or camera.
const upper = [0, 1, 2, 3, 4, 27, 28];
const tip = [0, 0, 1];
const aim = unit([0.056883, 0.99671, 0.057744]);
function pointForward(body) {
  const { read, write, chain } = tracks(body);
  const arm = chain(...upper, 30), wrist = compose(arm, read(32));
  const grip = compose(wrist, read(48)), oldAxis = rotate(grip.q, tip);
  const ik = chain(0, 69), support = chain(0, 69, 70, 71);
  // Split forearm roll between the arm, twist bone and hand. Keep the
  // wrist pivot, elbow, fingers and hand-to-grip transform intact.
  const align = unit([...cross(oldAxis, aim), 1 + dot(oldAxis, aim)]);
  const orientation = mul(mul(turn(aim, -95), align), wrist.q);
  const roll = turn([1, 0, 0], 50);
  write(30, mul(read(30).q, roll));
  write(31, mul(read(31).q, turn([1, 0, 0], 26)));
  write(32, mul(inv(mul(arm.q, roll)), orientation));

  // Rebuild both IK targets in parent space, including the unused support
  // hand. The visible second hand comes from a second, mirrored mesh.
  const moved = chain(...upper, 30, 32, 48);
  const tool = relative(ik, moved);
  write(70, tool.q, tool.t);
  const other = relative(chain(0, 69, 70), support);
  write(71, other.q, other.t);
  assert(Math.hypot(...diff(chain(...upper, 30, 32).t, wrist.t)) < 0.02);
  assert(Math.hypot(...diff(chain(0, 69, 70, 71).t, support.t)) < 0.02);
}

function verifyGeometry(body) {
  const { chain } = tracks(body);
  const grip = chain(...upper, 30, 32, 48), wrist = chain(...upper, 30, 32);
  const tool = chain(0, 69, 70), target = chain(0, 69, 70, 72);
  for (const [fk, ik] of [[grip, tool], [wrist, target]]) {
    assert(Math.hypot(...diff(fk.t, ik.t)) < 0.1);
    assert(Math.abs(dot(fk.q, ik.q)) > 0.99999);
  }
  const axis = rotate(grip.q, tip);
  assert(dot(axis, aim) > 0.99999);
  assert(axis[1] > 0.995 && grip.t[0] < -10 && grip.t[1] > 35);
  assert(add(grip.t, scale(axis, 78))[0] < -5);
}

function makeForwardPose(asset) {
  const hash = bytes => createHash('sha256').update(bytes).digest('hex');
  assert.equal(hash(asset.body), 'd50305161ebe5e5f98f33ef4cdf53daa3a5d25c65857d30b21b1f92af1da5065');
  assert.equal(asset.meta.ExportCount, 1);
  const names = asset.meta.Names.map(label =>
    label === pose ? forward : label === packagePath(pose) ? packagePath(forward) : label);
  assert(names.includes(forward) && names.includes(packagePath(forward)));
  const body = Buffer.from(asset.body);
  pointForward(body);
  verifyGeometry(body);
  const e = getExport(asset, pose);
  assert.equal(e.offset, 0);
  return rewrite(asset, { names, edits: [{ start: 0, end: e.size, bytes: body.subarray(0, e.size) }] });
}

// ABP_FPP reads these fields through its fast path after BlueprintUpdateAnimation.
// Switch only exact matches in the local anim instance, never the weapon default.
// Any equip, suspension or interruption restoring the stock pose is safe.
function patchSwordArms(asset) {
  const names = [...asset.meta.Names], imports = [], depInserts = [];
  const imp = name => importIndex(asset.meta, name);
  const name = text => {
    if (!names.includes(text)) names.push(text);
    return names.indexOf(text);
  };
  const append = bytes => {
    imports.push(bytes);
    return -asset.meta.Imports.length - imports.length;
  };
  function addPose(label) {
    assert(!asset.meta.Imports.includes(label));
    const pkg = append(i32(name('/Script/CoreUObject'), 0, name('Package'), 0, 0, name(packagePath(label)), 0));
    return append(i32(name('/Script/Engine'), 0, name('AnimSequence'), 0, pkg, name(label), 0));
  }
  const from = addPose(pose), to = addPose(forward);
  const equals = ensureFunctionImport(asset, names, imports, 'EqualEqual_ObjectObject', 'EqualEqual_ByteByte');
  const ptr = n => op(i32(n), 8);
  const object = n => sequence(token(0x20), ptr(n));
  const sub = (field, obj) => sequence(token(0x42), field, obj);
  const arms = imp('TrepangAnimInstance_FPP');
  const data = instance(field(name('WeaponAnimationData'), arms));
  const set = sub(field(name('AnimationSet'), imp('WeaponAnimationData')), data);
  const dual = instance(field(name('IsDualWielding'), arms));
  const owner = asset.layout.exports.indexOf(getExport(asset, 'ABP_FPP_C')) + 1;
  const suspended = instance(field(name('DualWieldTempDisabled'), owner));
  const math = (fn, ...params) => sequence(token(0x68), ptr(fn), ...params, token(0x16));
  const active = math(imp('BooleanAND'), dual, math(imp('Not_PreBool'), suspended));
  const guard = (test, address) => sequence(token(7), op(i32(address)), test);
  const script = readScript(asset.file, update);
  const ret = script.statements.at(-2);
  assert.equal(ret.desc, 'Return(ReturnExpression=Nothing)');
  assert.equal(script.statements.filter(s => s.bytes[0] === 4).length, 1);
  function swap(at, before, after) {
    return sequence(...slots.map(slot => {
      const value = sub(field(name(slot), imp('WeaponAnimSet')), set);
      const test = math(equals, value, object(before));
      const write = sequence(token(0x5f), value, object(after));
      at += 5 + test.size + write.size;
      return sequence(guard(test, at), write);
    }));
  }
  const start = ret.address + 5 + active.size;
  const on = swap(start, from, to);
  const offAt = start + on.size + 5;
  const off = swap(offAt, to, from);
  const code = sequence(guard(active, offAt), on, token(6), op(i32(offAt + off.size)), off);
  const edit = { start: script.start - 8, end: script.start + script.size, bytes: concat(
    i32(script.memory + code.size, script.size + code.bytes.length),
    asset.body.subarray(script.start, ret.offset), code.bytes, asset.body.subarray(ret.offset, script.start + script.size)) };
  addDeps(asset, getExport(asset, update).record, [arms, imp('WeaponAnimationData'), imp('WeaponAnimSet'),
    imp('BooleanAND'), imp('Not_PreBool'), equals, from, to], depInserts);
  return rewrite(asset, { names, imports, edits: [edit], depInserts });
}

function verifySwordArms(file, poseFile) {
  const meta = JSON.parse(inspect(file, '^Default__', '--meta'));
  const script = readScript(file, update);
  const code = script.statements.slice(-12);
  const address = i => code[i].bytes.readInt32LE(1);
  assert.match(code[0].desc, /^JumpIfNot.*BooleanAND.*IsDualWielding@TrepangAnimInstance_FPP.*Not_PreBool.*DualWieldTempDisabled@ABP_FPP_C/);
  assert.equal(address(0), code[6].address);
  assert.equal(address(5), code[10].address);
  for (const [start, oldName, newName] of [[1, pose, forward], [6, forward, pose]]) {
    for (const [i, slot] of slots.entries()) {
      const n = start + i * 2;
      const [test, write] = code.slice(n, n + 2);
      assert.match(test.desc, /^JumpIfNot.*EqualEqual_ObjectObject/);
      assert.equal(address(n), code[n + 2].address);
      assert.match(write.desc, /^LetObj.*StructMemberContext/);
      assert(write.desc.includes(slot + '@WeaponAnimSet#'));
      assert.match(write.desc, /AnimationSet@WeaponAnimationData#.*WeaponAnimationData@TrepangAnimInstance_FPP#/);
      assert.equal(test.bytes.readInt32LE(test.bytes.length - 5), importIndex(meta, oldName));
      assert.equal(write.bytes.readInt32LE(write.bytes.length - 4), importIndex(meta, newName));
    }
  }
  const anim = JSON.parse(inspect(poseFile, '^' + forward + '$', '--meta'));
  const body = fs.readFileSync(poseFile + '.uexp');
  readLayout(fs.readFileSync(poseFile + '.uasset'), body, anim);
  assert.equal(anim.ExportCount, 1);
  assert(anim.Names.includes(forward) && anim.Names.includes(packagePath(forward)));
  assert.match(inspect(poseFile, '^' + forward + '$', '--properties'), /NumFrames: 6 /);
  verifyGeometry(body);
}

module.exports = { armsPath, swordPath, idlePath: assetPath(pose), forwardPath: assetPath(forward),
  makeForwardPose, patchSwordArms, verifySwordArms };
