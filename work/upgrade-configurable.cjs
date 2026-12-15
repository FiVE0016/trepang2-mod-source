'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { oldWork, stockPath, baseWeaponPath, digest, inspect, readLayout } = require('./upgrade-reload.cjs');
const { Pak, packV3 } = require(path.join(oldWork, 'pak.js'));
const { applyPumpAndReload } = require('./upgrade-fast-pump.cjs');
const { applyShotgunWall } = require('./upgrade-shotgun-wall.cjs');
const { applyPlayerSettings } = require('./upgrade-player-settings.cjs');
const { applyFocus, focusRates } = require('./upgrade-focus.cjs');
const { patchSlideHit, verifySlideHit } = require('./fix-focus-slide-hit.cjs');
const { patchFeedback, verifyFeedback } = require('./fix-focus-feedback.cjs');
const { patchWeaponClocks, verifyWeaponClocks, patchWeaponPlayer, verifyWeaponPlayer } =
  require('./fix-focus-weapon.cjs');
const { applyMovementRamp } = require('./upgrade-movement-ramp.cjs');
const { applyPlayerBallistics, verifyBallistics } = require('./upgrade-player-ballistics.cjs');
const { autoRifle, patchAutoRifleTaserDamage } = require('./upgrade-auto-rifle-taser.cjs');
const { damageCheat, patchDamageRange, patchDamageCheatState, verifyDamageCheat } = require('./upgrade-player-damage.cjs');
const { applyWeaponSpeed } = require('./upgrade-weapon-speed.cjs');
const { loadingWidget, patchBootMovies, patchLoadingWidget, verifyStartup } = require('./upgrade-startup.cjs');
const { patchProceduralVectors } = require('./upgrade-accuracy.cjs');
const cheatSave = require('./upgrade-cheat-persistence.cjs');
const autoFire = require('./upgrade-auto-fire.cjs');
const { patchDualPlayer, patchDualWeapon, verifyDual } = require('./upgrade-dual-wield.cjs');
const { patchAdsAccuracy, verifyAdsAccuracy } = require('./fix-ads-accuracy.cjs');
const { minigunPath, patchMinigun, verifyMinigun, minigunAnimPath, patchMinigunAnim, verifyMinigunAnim } =
  require('./fix-dual-minigun.cjs');
const { patchDualLauncherDelay, verifyDualLauncherDelay } = require('./fix-dual-launcher-delay.cjs');
const { patchLauncherCamera, verifyLauncherCamera } = require('./fix-launcher-camera.cjs');
const { applyLauncherModel, verifyLauncherModel } = require('./fix-launcher-model.cjs');
const { patchLauncherReload, verifyLauncherReload, patchLauncherNotify, verifyLauncherNotify } = require('./fix-launcher-reload.cjs');
const { patchLiveShell, verifyLiveShell } = require('./fix-live-shell.cjs');
const armsPath = 'CPPFPS/Content/Character/NPC/Human/Animation/Core/ABP_FPP';
const { patchLiveSword, verifyLiveSword } = require('./upgrade-focus-sword.cjs');
const { patchLiveReload, verifyLiveReload } = require('./fix-live-reload.cjs');
const { patchLiveBlends, verifyLiveBlends } = require('./fix-live-blends.cjs');
const { patchTransitions, verifyTransitions } = require('./fix-focus-transitions.cjs');
const { applyZhText, verifyZhText } = require('./upgrade-zh-text.cjs');
const { applyReserves, verifyReserves, patchReservePickup, verifyReservePickup } = require('./upgrade-reserves.cjs');
const { patchAutoFireWeapon, verifyAutoFireWeapon } = require('./upgrade-hold-mode.cjs');
const { applyCheatNotice, verifyCheatNotice } = require('./upgrade-cheat-notice.cjs');
const { patchHostageIdle, verifyHostageIdle } = require('./fix-hostage-idle.cjs');
const { patchHostageExecution, verifyHostageExecution } = require('./fix-hostage-execution.cjs');

const { checkGame, message } = require('./game-paths.cjs');
const { ensureBaselines } = require('./build-baselines.cjs');
const root = path.join(__dirname, '..');
const outputs = path.join(root, 'outputs');
const backups = path.join(root, 'backups', 'Trepang2-15205727');
const paks = path.dirname(stockPath);
const outputName = 'CheatsAndRageCompletion_Configurable_P.pak';
const gameInstance = 'CPPFPS/Content/Blueprint/Game/GameInstanceBP';
const playerPath = 'CPPFPS/Content/Blueprint/Player/PlayerBP';
const accuracyName = 'CheatsAndRageCompletion_Reload_Accuracy_P.pak';
const reloadName = 'CheatsAndRageCompletion_Reload_P.pak';
const installedNames = new Set([
  accuracyName, reloadName, 'CheatsAndRageCompletion_Reload_Accuracy_FastPump_P.pak',
  'CheatsAndRageCompletion_Reload_FastPump_ShotgunWall72_P.pak',
  'CheatsAndRageCompletion_ShotgunWall72_CheatSave_P.pak',
  'CheatsAndRageCompletion_ShotgunWall72_CheatSave_CloakFire_P.pak', outputName,
]);

const defaults = Object.freeze({ cloakFire: true, cloakInteract: true,
  cloakGrenade: true, cloakHostage: true, cloakMelee: true, pumpSpeed: 6, pellets: 72, shotgunSpread: 2,
  normalReloadSpeed: 4, focusReloadSpeed: 2, zeroRecoil: true, zeroSpread: true, firstPersonRecoilScale: 1, saveCheats: true,
  unlockExtras: true, rageRecords: true, weaponSwitchSpeed: 3, meleeSpeed: 4, skipStartup: true,
  focusWorldPercent: 1, focusPlayerPercent: 50,
  playerNoDistanceFalloff: true, shotgunDisk: true, shotgunDiskDiameter: 2 });
const ranges = { pumpSpeed: [1, 12], pellets: [1, 128], shotgunSpread: [0, 8],
  normalReloadSpeed: [0.5, 8], focusReloadSpeed: [0.5, 8], firstPersonRecoilScale: [0, 2],
  weaponSwitchSpeed: [1, 8], meleeSpeed: [1, 8],
  focusWorldPercent: [0.01, 100], focusPlayerPercent: [1, 200], shotgunDiskDiameter: [0.25, 10] };

function readConfig(file) {
  const profile = file ? JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) : {};
  assert(profile && typeof profile === 'object' && !Array.isArray(profile), message('配置文件必须是 JSON 对象。', 'The configuration must be a JSON object.'));
  // Old external profiles can still be loaded after moving invulnerability into the game menu.
  delete profile.invulnerable;
  for (const key of Object.keys(profile)) assert(Object.hasOwn(defaults, key), message(`未知配置项 ${key}`, `Unknown setting ${key}`));
  const settings = { ...defaults, ...profile };
  for (const [key, value] of Object.entries(settings)) {
    if (Object.hasOwn(ranges, key)) {
      const [min, max] = ranges[key];
      assert(typeof value === 'number' && Number.isFinite(value) && min <= value && value <= max,
        message(`${key} 必须在 ${min} 和 ${max} 之间。`, `${key} must be between ${min} and ${max}.`));
    } else {
      assert.equal(typeof value, 'boolean', message(`${key} 必须是开关。`, `${key} must be true or false.`));
    }
  }
  assert(Number.isInteger(settings.pellets), message('弹丸数必须是整数。', 'Pellet count must be a whole number.'));
  return settings;
}

const asPak = entries => ({ entries, get: name => entries.get(name) });
const putPair = (entries, asset, [head, body]) => {
  entries.set(asset + '.uasset', head);
  entries.set(asset + '.uexp', body);
};

function setBaseWeaponFeedback(entries, source, scratch, scale) {
  const merge = (head, body, label) => {
    const location = path.join(scratch, label);
    for (const [ext, bytes] of [['.uasset', head], ['.uexp', body]]) cheatSave.write(location, baseWeaponPath + ext, bytes);
    const meta = JSON.parse(inspect(path.join(location, baseWeaponPath), '^Default__', '--meta'));
    readLayout(head, body, meta);
    return { meta, body };
  };
  const before = merge(source.get(baseWeaponPath + '.uasset'), source.get(baseWeaponPath + '.uexp'), 'original-cdo');
  const after = merge(entries.get(baseWeaponPath + '.uasset'), entries.get(baseWeaponPath + '.uexp'), 'modified-cdo');
  const pick = meta => meta.Defaults.find(owner => owner.Name === 'Default__BaseWeaponBP_C');
  const stock = pick(before.meta);
  const mod = pick(after.meta);
  assert.equal(stock.Size, mod.Size);
  assert.deepEqual(after.meta.Names.slice(0, before.meta.Names.length), before.meta.Names);
  assert.deepEqual(after.meta.Imports, before.meta.Imports);
  const result = Buffer.from(after.body);
  before.body.copy(result, mod.Offset, stock.Offset, stock.Offset + stock.Size);
  if (scale !== 1) assert(patchProceduralVectors(result, after.meta, scale).length > 0, 'Shared first-person recoil weights not found.');
  entries.set(baseWeaponPath + '.uexp', result);
}

function setWeaponFeedback(entries, stock, baseline, reload, scratch, scale) {
  setBaseWeaponFeedback(entries, reload, scratch, scale);
  if (scale === 1) return; // The original weapon assets already provide the selected strength.

  const originals = [...baseline.entries.keys()].filter(name => name.endsWith('.uasset') && !reload.entries.has(name));
  const metadataList = path.join(scratch, 'feedback-assets.txt');
  const directory = path.join(scratch, 'feedback-stock');
  const candidates = originals.map(headerPath => {
    const asset = headerPath.slice(0, -7);
    const dataPath = asset + '.uexp';
    assert(stock.get(headerPath).equals(baseline.get(headerPath)), headerPath);
    assert(!entries.has(headerPath) && !entries.has(dataPath), `Unexpected feedback asset overlap: ${asset}`);
    const head = stock.get(headerPath);
    const body = Buffer.from(stock.get(dataPath));
    cheatSave.write(directory, headerPath, head);
    cheatSave.write(directory, dataPath, body);
    return { asset, head, body, file: path.join(directory, asset) };
  });
  assert.equal(candidates.length, 9);
  fs.writeFileSync(metadataList, candidates.map(c => c.file).join('\n'));
  const metadata = inspect('--meta-batch', metadataList).trim().split(/\r?\n/).map(JSON.parse);
  assert.equal(metadata.length, candidates.length);
  for (const [index, candidate] of candidates.entries()) {
    const { Meta, File } = metadata[index];
    assert.equal(File, candidate.file);
    assert(patchProceduralVectors(candidate.body, Meta, scale).length > 0, candidate.asset);
    if (scale === 0) assert(candidate.body.equals(baseline.get(candidate.asset + '.uexp')), candidate.asset);
    putPair(entries, candidate.asset, [candidate.head, candidate.body]);
  }
}

function build(settings, scratch) {
  checkGame(stockPath);
  ensureBaselines(outputs);
  const accuracy = path.join(outputs, accuracyName);
  const stockReload = path.join(outputs, reloadName);
  assert.equal(digest(accuracy), 'c6331f7110ced546319e12b03d70d10476406020528ca91d1430bc5285fe3536');
  assert.equal(digest(stockReload), 'dd63b5a5448ad8798bca176b7a2b4e352e5cb658c001f57fc70804e4ff5b2ba8');
  const stock = new Pak(stockPath);
  const baseline = new Pak(accuracy);
  const reload = new Pak(stockReload);
  try {
    const entries = new Map();
    for (const name of baseline.entries.keys()) {
      const shared = name === baseWeaponPath + '.uasset' || name === baseWeaponPath + '.uexp';
      const progression = name === gameInstance + '.uasset' || name === gameInstance + '.uexp';
      const weaponVisuals = !reload.entries.has(name);
      if (shared || (progression && settings.rageRecords) ||
        (!progression && !weaponVisuals && settings.unlockExtras)) entries.set(name, baseline.get(name));
    }
    applyPumpAndReload(stock, entries, path.join(scratch, 'pump'), {
      ...settings, focusAnimationRate: settings.focusPlayerPercent / 100,
    });
    applyShotgunWall(stock, entries, path.join(scratch, 'shotgun'), settings);
    setWeaponFeedback(entries, stock, baseline, reload, scratch, settings.firstPersonRecoilScale);
    applyWeaponSpeed(stock, entries, scratch, settings);
    applyPlayerSettings(stock, entries, scratch, settings);
    applyFocus(stock, entries, path.join(scratch, 'focus'), settings);
    applyMovementRamp(stock, entries, path.join(scratch, 'movement'));
    const load = asset => cheatSave.loadAsset(asset, stock, asPak(entries));
    putPair(entries, baseWeaponPath, patchReservePickup(load(baseWeaponPath)));
    applyPlayerBallistics(stock, entries, settings);

    // Each step reads the preceding revision, including the movement and
    // ballistics edits. Validate all clock changes on the final combined assets.
    const rates = focusRates(settings);
    for (const patch of [patchSlideHit, patchFeedback, patchTransitions, patchWeaponPlayer, patchHostageIdle,
      patchHostageExecution, patchLiveSword, patchLiveBlends, patchLiveReload,
      patchDualLauncherDelay, patchLauncherCamera]) {
      putPair(entries, playerPath, patch(load(playerPath), rates));
    }
    putPair(entries, armsPath, patchLiveShell(load(armsPath), rates));
    putPair(entries, armsPath, patchLauncherNotify(load(armsPath)));
    applyLauncherModel(stock, entries);
    putPair(entries, baseWeaponPath, patchWeaponClocks(load(baseWeaponPath), rates));
    putPair(entries, baseWeaponPath, patchAutoFireWeapon(load(baseWeaponPath)));
    putPair(entries, playerPath, patchDualPlayer(load(playerPath)));
    putPair(entries, baseWeaponPath, patchDualWeapon(load(baseWeaponPath)));
    putPair(entries, baseWeaponPath, patchLauncherReload(load(baseWeaponPath)));
    putPair(entries, baseWeaponPath, patchAdsAccuracy(load(baseWeaponPath), settings));
    putPair(entries, minigunPath, patchMinigun(load(minigunPath), rates));
    putPair(entries, minigunAnimPath, patchMinigunAnim(load(minigunAnimPath), rates));
    putPair(entries, autoRifle, patchAutoRifleTaserDamage(load(autoRifle)));
    applyReserves(entries, load);
    const widget = 'CPPFPS/Content/UI/UI_CheatWidget';
    const template = 'CPPFPS/Content/UI/SubMenu/Cheats/BaseCheatObject';
    let cheats;
    if (settings.saveCheats) {
      const slider = 'CPPFPS/Content/UI/SubMenu/Cheats/UI_CheatSliderPopup';
      const empty = 'CPPFPS/Content/Maps/HordeMode/Export/NullSaveObj';
      const carrier = 'CPPFPS/Content/Maps/HordeMode/Export/Trepang2ModCheatSettings';
      const settingsClass = 'CPPFPS/Content/Blueprint/Game/Settings/GameSettingsSave';
      const instance = load(gameInstance);
      cheats = cheatSave.collectCheats(instance, stock, asPak(entries));
      cheats.push(...autoFire.weaponOptions.map(option => option.saveField));
      putPair(entries, gameInstance, cheatSave.patchGame(instance, cheats));
      putPair(entries, widget, cheatSave.patchCheatWidget(load(widget)));
      putPair(entries, slider, cheatSave.patchSlider(load(slider)));
      putPair(entries, carrier, cheatSave.makeCarrier(load(empty), load(template), load(settingsClass), cheats));
    }
    putPair(entries, damageCheat, patchDamageRange(load(damageCheat)));
    putPair(entries, gameInstance, patchDamageCheatState(load(gameInstance)));
    for (const option of autoFire.weaponOptions) {
      putPair(entries, option.asset, autoFire.makeWeaponCheat(load(autoFire.templateCheat), option));
    }
    putPair(entries, autoFire.adsCheat, autoFire.renameAds(load(autoFire.adsCheat)));
    putPair(entries, gameInstance, autoFire.patchAutoFireGame(load(gameInstance), load(template)));
    putPair(entries, widget, autoFire.patchAutoFireWidget(load(widget)));
    if (settings.skipStartup) {
      putPair(entries, gameInstance, patchBootMovies(load(gameInstance)));
      putPair(entries, loadingWidget, patchLoadingWidget(load(loadingWidget)));
    }

    applyCheatNotice(stock, entries, path.join(scratch, 'notice'), settings);
    applyZhText(stock, entries, path.join(scratch, 'zh'));
    const tree = path.join(scratch, 'verify');
    for (const [entry, bytes] of entries) cheatSave.write(tree, entry, bytes);
    if (cheats) cheatSave.verifyScripts(tree, cheats);
    autoFire.verifyAutoFire(tree, gameInstance, widget);
    verifyAutoFireWeapon(path.join(tree, baseWeaponPath));
    verifyDual(path.join(tree, playerPath), path.join(tree, baseWeaponPath));
    verifyLauncherReload(path.join(tree, baseWeaponPath));
    verifyAdsAccuracy(path.join(tree, baseWeaponPath), settings);
    verifyMinigun(path.join(tree, minigunPath), rates);
    verifyMinigunAnim(path.join(tree, minigunAnimPath), rates);
    verifyZhText(tree);
    verifyReserves(tree);
    verifyReservePickup(path.join(tree, baseWeaponPath));
    verifyCheatNotice(tree, settings);
    verifyDamageCheat(tree);
    verifyBallistics(tree, settings);
    for (const verify of [verifySlideHit, verifyFeedback, verifyTransitions, verifyWeaponPlayer, verifyHostageIdle,
      verifyHostageExecution, verifyLiveSword, verifyLiveBlends, verifyLiveReload,
      verifyDualLauncherDelay, verifyLauncherCamera]) {
      verify(path.join(tree, playerPath), rates);
    }
    verifyLiveShell(path.join(tree, armsPath), rates);
    verifyLauncherNotify(path.join(tree, armsPath));
    verifyLauncherModel(tree, stock);
    verifyWeaponClocks(path.join(tree, baseWeaponPath), rates);
    if (settings.skipStartup) verifyStartup(tree);
    const candidate = path.join(scratch, outputName);
    packV3(candidate, entries);
    console.log(inspect(candidate, '--verify-pak', tree, String(entries.size)).trim());
    const packed = new Pak(candidate);
    try {
      assert.equal(packed.entries.size, entries.size);
      for (const [name, bytes] of entries) assert(packed.get(name).equals(bytes), name);
    } finally { packed.close(); }
    return candidate;
  } finally {
    stock.close();
    baseline.close();
    reload.close();
  }
}

function assertGameClosed() {
  const running = execFileSync('tasklist.exe', ['/FO', 'CSV', '/NH'], { windowsHide: true, encoding: 'utf8' });
  assert(!/^"(?:CPPFPS|CPPFPS-Win64-Shipping|Trepang2)\.exe"/im.test(running),
    message('《海参 2》正在运行。请从游戏菜单退出到桌面，再应用配置。', 'Trepang2 is running. Exit to the desktop before applying a configuration.'));
}

function install(candidate) {
  assertGameClosed();
  checkGame(stockPath, true);
  const active = [];
  for (const item of fs.readdirSync(paks, { withFileTypes: true })) {
    if (!item.isFile() || item.name === 'CPPFPS-WindowsNoEditor.pak' || !item.name.toLowerCase().endsWith('.pak')) continue;
    if (installedNames.has(item.name)) active.push(item.name);
  }
  const destination = path.join(paks, outputName);
  const targetHash = digest(candidate);
  if (active.length === 1 && active[0] === outputName && digest(destination) === targetHash) return destination;
  assert(active.length <= 1, message('发现多个本 Mod 版本。请先保留要替换的版本。', 'Multiple versions of this mod found. Keep only the version to replace in Paks.'));
  const current = active.length ? path.join(paks, active[0]) : null;
  const pending = destination + '.pending';
  const parked = current && current + '.previous';
  assert(!fs.existsSync(pending) && !(parked && fs.existsSync(parked)), message('游戏目录中有未完成的 Mod 替换文件。', 'The Paks folder contains files from an unfinished installation.'));
  fs.copyFileSync(candidate, pending, fs.constants.COPYFILE_EXCL);
  let replaced = false;
  let published = false;
  try {
    assert.equal(digest(pending), targetHash);
    if (current) {
      fs.mkdirSync(backups, { recursive: true });
      const oldHash = digest(current);
      let backup = path.join(backups, active[0]);
      if (fs.existsSync(backup) && digest(backup) !== oldHash) {
        backup = path.join(backups, `${path.basename(active[0], '.pak')}-${oldHash.slice(0, 12)}.pak`);
      }
      if (!fs.existsSync(backup)) fs.copyFileSync(current, backup, fs.constants.COPYFILE_EXCL);
      assert.equal(digest(backup), oldHash);
      assertGameClosed();
      fs.renameSync(current, parked);
      replaced = true;
    }
    assertGameClosed();
    fs.renameSync(pending, destination);
    published = true;
    assert.equal(digest(destination), targetHash);
    if (replaced) fs.unlinkSync(parked);
    return destination;
  } catch (err) {
    if (published && fs.existsSync(destination)) fs.unlinkSync(destination);
    if (replaced && fs.existsSync(parked)) fs.renameSync(parked, current);
    throw err;
  } finally {
    if (fs.existsSync(pending)) fs.unlinkSync(pending);
  }
}

function main(args) {
  let config;
  let apply = false;
  for (let index = 0; index < args.length; index++) {
    if (args[index] === '--install') apply = true;
    else if (args[index] === '--config') config = args[++index];
    else throw new Error(message(`未知参数 ${args[index]}`, `Unknown argument ${args[index]}`));
  }
  if (apply) assertGameClosed();
  const settings = readConfig(config);
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'trepang2-config-'));
  try {
    const candidate = build(settings, scratch);
    const output = path.join(outputs, outputName);
    fs.copyFileSync(candidate, output);
    console.log(message(`PAK 已生成并校验：${output}`, `Built and verified ${output}`));
    console.log(`SHA-256 ${digest(candidate)}`);
    if (apply) console.log(message('已安装：', 'Installed ') + install(candidate));
  } finally {
    const resolved = path.resolve(scratch);
    assert(path.dirname(resolved) === path.resolve(os.tmpdir()) && /^trepang2-config-/.test(path.basename(resolved)));
    fs.rmSync(resolved, { recursive: true, force: true });
  }
}

module.exports = { build, install, readConfig };

if (require.main === module) {
  try { main(process.argv.slice(2)); }
  catch (error) {
    console.error(error.message);
    if (!(error instanceof assert.AssertionError) || !/^[\u3000-\u9fff《]/.test(error.message)) console.error(error.stack);
    process.exitCode = 1;
  }
}
