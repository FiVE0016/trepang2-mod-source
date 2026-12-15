'use strict';

// Regenerate both build inputs from a local Build 15205727 installation.
// No prebuilt mod, extracted catalog, game data or save file is an input.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { oldWork, stockPath, baseWeaponPath, inspect, digest, concat, i32, one,
  readLayout, readScript, patchBaseWeapon } = require('./upgrade-reload.cjs');
const { patchWeaponHooks, patchProceduralVectors } = require('./upgrade-accuracy.cjs');
const { rewrite } = require('./upgrade-cheat-persistence.cjs');
const { Pak, packV3 } = require(path.join(oldWork, 'pak.js'));

const baselines = [
  ['CheatsAndRageCompletion_Reload_P.pak', 'dd63b5a5448ad8798bca176b7a2b4e352e5cb658c001f57fc70804e4ff5b2ba8'],
  ['CheatsAndRageCompletion_Reload_Accuracy_P.pak', 'c6331f7110ced546319e12b03d70d10476406020528ca91d1430bc5285fe3536'],
];
const outputs = path.resolve(__dirname, '../outputs');
const game = 'CPPFPS/Content/Blueprint/Game/GameInstanceBP';
const option = 'CPPFPS/Content/UI/WeaponCustomization/UI_WeaponOption';
const put = (entries, asset, [head, body]) => {
  entries.set(asset + '.uasset', head);
  entries.set(asset + '.uexp', body);
};
function stage(dir, label, head, body) {
  const file = path.join(dir, label);
  fs.writeFileSync(file + '.uasset', head);
  fs.writeFileSync(file + '.uexp', body);
  return file;
}
function parse(dir, label, source, name) {
  const head = source.get(name + '.uasset'), body = source.get(name + '.uexp');
  const file = stage(dir, label, head, body);
  return { head, body, file, meta: JSON.parse(inspect(file, '^Default__', '--meta')) };
}

// Borrow existing local variables and the game's own GetAnyCheatsActive
// call. Only overwrite the local completion difficulty when cheats are on.
function completionEdit(script, at, flag, destination, call) {
  assert.equal(flag.length, 17);
  assert.equal(flag[0], 0);
  assert.equal(destination.length, 51);
  assert.equal(destination[0], 0x0f);
  // EX_LocalVirtualFunction, EX_JumpIfNot, EX_Let. In-memory field paths
  // take 8 bytes and FNames take 12, unlike the serialized representation.
  const delta = 23 + 14 + 29;
  const code = concat(call, flag, Buffer.from([0x16, 0x07]), i32(at.address + delta),
    flag, destination, Buffer.from([0x24, 5]));
  const parts = [];
  const addresses = new Set(script.statements.map(s => s.address));
  for (const s of script.statements) {
    if (s === at) parts.push(code);
    const bytes = Buffer.from(s.bytes);
    if ([6, 7, 0x4c].includes(bytes[0])) {
      const target = bytes.readUInt32LE(1);
      assert(addresses.has(target) && target !== at.address);
      if (target > at.address) bytes.writeUInt32LE(target + delta, 1);
    } else {
      assert(!/CodeOffset=|PushingAddress=|ComputedJump|SwitchValue|SkipOffsetConst/.test(s.desc));
    }
    parts.push(bytes);
  }
  return { start: script.start - 8, end: script.start + script.size,
    bytes: concat(i32(script.memory + delta, script.size + code.length), ...parts) };
}

function objectTag(meta, name) {
  const key = meta.Names.indexOf(name), type = meta.Names.indexOf('ObjectProperty');
  assert(key >= 0 && type >= 0);
  return concat(i32(key, 0, type, 0, 4, 0), Buffer.alloc(1));
}

function gameInstance(asset) {
  const { file, head, body, meta } = asset;
  const defaults = one(meta.Defaults, x => x.Name === 'Default__GameInstanceBP_C');
  const outfits = objectTag(meta, one(meta.Names, name => name.startsWith('UnlockReq_2_')));
  let count = 0;
  for (let at = body.indexOf(outfits, defaults.Offset);
    at >= defaults.Offset && at + 29 <= defaults.Offset + defaults.Size;
    at = body.indexOf(outfits, at + 29)) {
    const id = body.readInt32LE(at + 25);
    if (!id) continue;
    assert.match(meta.Imports[-id - 1], /^UR_(?:Outfit_|Cheat_FinishedGame|Menu_SyndicateHQCompleted)/);
    body.writeInt32LE(0, at + 25);
    count++;
  }
  assert.equal(count, 6);

  const detect = readScript(file, 'GetLowestDifficultyThisMission').statements;
  assert.match(detect[0].desc, /^LocalVirtualFunction\(VirtualFunctionName=GetAnyCheatsActive,/);
  assert.equal(detect[1].address, 23);
  const call = detect[0].bytes.subarray(0, 9);
  const mission = readScript(file, 'CompleteCurrentMission');
  const condition = one(mission.statements, s => /^JumpIfNot.*K2Node_ClassDynamicCast_bSuccess/.test(s.desc));
  const assignment = one(mission.statements, s => /^Let\(Property=\[Difficulty_.*GetLowestDifficultyThisMission/.test(s.desc));
  const save = one(mission.statements, s => s.desc.includes('VirtualFunctionName=MissionCompleted,'));
  assert.equal(assignment.offset + assignment.bytes.length, save.offset);
  const survival = readScript(file, 'SetSurvivalMapCompleted');
  const valid = one(survival.statements, s => /^PopExecutionFlowIfNot.*CallFunc_IsValid_ReturnValue/.test(s.desc));
  const next = survival.statements[survival.statements.indexOf(valid) + 1];
  const field = one(survival.statements, s => /^Let\(Property=\[Difficulty_.*StructMemberContext.*CompletedInfo@/.test(s.desc));
  assert.equal(field.bytes[51], 0x42);
  const local = concat(field.bytes.subarray(0, 17), field.bytes.subarray(51));
  return rewrite({ ...asset, layout: readLayout(head, body, meta) }, { names: meta.Names, edits: [
    completionEdit(mission, save, condition.bytes.subarray(5), assignment.bytes.subarray(0, 51), call),
    completionEdit(survival, next, valid.bytes.subarray(1), local, call),
  ] });
}

function attachmentMenu({ head, body, file }) {
  const { statements } = readScript(file, 'ExecuteUbergraph_UI_WeaponOption');
  const branch = one(statements, s => /^JumpIfNot.*CallFunc_GetWeaponCustomizationUnlocked_Unlocked@/.test(s.desc));
  const locked = one(statements, s => s.address === branch.bytes.readUInt32LE(1));
  const available = statements[statements.indexOf(branch) + 1];
  assert.match(locked.desc, /VirtualFunctionName=SetLocked/);
  assert.equal(available.desc, 'PopExecutionFlow');
  body.writeUInt32LE(available.address, branch.offset + 1);
  return [head, body];
}

function catalog(stock, entries, dir, gameMeta) {
  const cheats = one(gameMeta.Defaults, x => x.Name === 'Default__GameInstanceBP_C').CheatImports;
  assert.equal(new Set(cheats).size, 41);
  const counts = [0, 0, 0, 0];
  const groups = [
    /^UI\/SubMenu\/Cheats\/Categories\//,
    /^Character\/Player\/FPArms\/Materials\/Customization\/.*BP_PC_/,
    /^Maps\/HordeMode\/BuyZone\/Items.*\/BZ_(?:Item|Weap)_/,
    /^Weapon\/[^/]+\/Skins\/.*WS_/,
  ];
  const targets = [];
  for (const name of stock.entries.keys()) {
    if (!name.startsWith('CPPFPS/Content/') || !name.endsWith('.uasset')) continue;
    const group = groups.findIndex(re => re.test(name.slice('CPPFPS/Content/'.length)));
    if (group === -1) continue;
    const klass = path.posix.basename(name, '.uasset') + '_C';
    if (!group && !cheats.includes(klass)) continue;
    const head = stock.get(name);
    if (!head.includes(Buffer.from('UnlockReq\0'))) continue;
    const asset = name.slice(0, -7);
    const body = stock.get(asset + '.uexp');
    const file = stage(dir, 'item-' + targets.length, head, body);
    targets.push({ asset, klass, group, file, head, body });
  }
  const list = path.join(dir, 'items.txt');
  fs.writeFileSync(list, targets.map(t => t.file).join('\n'));
  const metadata = inspect('--meta-batch', list).trim().split(/\r?\n/).map(JSON.parse);
  assert.equal(metadata.length, targets.length);
  for (const [i, { Meta: meta, File }] of metadata.entries()) {
    const { asset, klass, group, file, head, body } = targets[i];
    assert.equal(File, file);
    const defaults = one(meta.Defaults, d => d.Name === 'Default__' + klass);
    if (!defaults.Unlock) continue;
    assert.equal(defaults.UnlockType, 'ObjectProperty');
    assert(defaults.Unlock < 0 && /_C$/.test(meta.Imports[-defaults.Unlock - 1]));
    const key = concat(objectTag(meta, 'UnlockReq'), i32(defaults.Unlock));
    const data = body.subarray(defaults.Offset, defaults.Offset + defaults.Size);
    const at = data.indexOf(key);
    assert(at >= 0 && at === data.lastIndexOf(key), asset);
    data.writeInt32LE(0, at + 25);
    put(entries, asset, [head, body]);
    counts[group]++;
  }
  assert.deepEqual(counts, [38, 126, 19, 662]);
}

function reloadFiles(stock, dir) {
  const entries = new Map();
  const instance = parse(dir, 'game', stock, game);
  put(entries, game, gameInstance(instance));
  catalog(stock, entries, dir, instance.meta);
  put(entries, option, attachmentMenu(parse(dir, 'option', stock, option)));
  const { head, body, file, meta } = parse(dir, 'base', stock, baseWeaponPath);
  put(entries, baseWeaponPath, patchBaseWeapon(head, body, file, meta));
  return entries;
}

function addAccuracy(stock, entries, dir) {
  const { head, body, file, meta } = parse(dir, 'reload', entries, baseWeaponPath);
  put(entries, baseWeaponPath, patchWeaponHooks(head, body, file, meta));
  // Only these nine stock classes override the shared procedural vectors.
  const classes = ['AssaultRifle', 'AutoRifle', 'Crossbow', 'DMR', 'LMG', 'Pistol', 'Revolver', 'SMG', 'Shotgun'];
  for (const name of [baseWeaponPath, ...classes.map(c => 'CPPFPS/Content/Weapon/' + c + '/BP_' + c)]) {
    const item = parse(dir, path.posix.basename(name), name === baseWeaponPath ? entries : stock, name);
    assert(patchProceduralVectors(item.body, item.meta).length > 0, name);
    put(entries, name, [item.head, item.body]);
  }
}

function checked(file, expected) {
  if (!fs.existsSync(file)) return false;
  const info = fs.lstatSync(file);
  assert(info.isFile() && info.size < 5 * 1024 * 1024 && digest(file) === expected,
    'Unrecognized build input. Move it aside before rebuilding. 文件与已知版本不符，请先移走该文件。\n' + file);
  return true;
}

function ensureBaselines(directory = outputs) {
  const root = path.resolve(directory);
  const required = baselines.filter(([name, hash]) => !checked(path.join(root, name), hash));
  if (!required.length) return;
  assert(fs.existsSync(stockPath) && fs.statSync(stockPath).isFile(),
    'Missing original game PAK. 未找到原版游戏包。\n' + stockPath);
  const manifest = path.resolve(path.dirname(stockPath), '../../../../../appmanifest_1164940.acf');
  if (fs.existsSync(manifest)) {
    assert(/"buildid"\s+"15205727"/.test(fs.readFileSync(manifest, 'utf8')),
      'Expected Trepang2 Build 15205727. 仅支持游戏版本 15205727。');
  }
  fs.mkdirSync(root, { recursive: true });
  const dir = fs.mkdtempSync(path.join(root, '.baseline-'));
  try {
    const stock = new Pak(stockPath);
    try {
      const entries = reloadFiles(stock, dir);
      for (const [index, [name, hash]] of baselines.entries()) {
        if (index === 1) addAccuracy(stock, entries, dir);
        const file = path.join(dir, name);
        packV3(file, entries);
        assert.equal(digest(file), hash, 'Build 15205727 output mismatch: ' + name);
      }
    } finally {
      stock.close();
    }

    // Publish only after both digests match. A concurrent builder may have
    // finished first, but never replace a file that was already there.
    for (const [name, hash] of required) {
      const to = path.join(root, name);
      try {
        fs.copyFileSync(path.join(dir, name), to, fs.constants.COPYFILE_EXCL);
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
      }
      assert(checked(to, hash), name);
    }
  } finally {
    // Only remove the unique, flat scratch directory created above.
    for (const name of fs.readdirSync(dir)) fs.unlinkSync(path.join(dir, name));
    fs.rmdirSync(dir);
  }
}

module.exports = { ensureBaselines };

if (require.main === module) {
  const dir = path.resolve(process.argv[2] || outputs);
  ensureBaselines(dir);
  for (const [name, hash] of baselines) console.log(hash, path.join(dir, name));
}
