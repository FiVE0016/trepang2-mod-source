'use strict';

const { reserveLimit } = require('./upgrade-reserves.cjs');

const modVersion = '2026.12.15.7';
const namespace = 'Trepang2Mod';
const noticeKey = 'CombatCustomizer.CheatNotice';

// English source text also covers cultures with no mod translation.
// Keys are independent of the command names and saved cheat state.
const options = {
  HoldToFire: {
    en: ['Hold to Fire', 'Hold the trigger to repeat semi-auto shots. Dual weapons alternate. Burst, charge and release actions keep their normal controls.'],
    'zh-Hans': ['半自动连发', '普通单发武器按住扳机持续射击，双持时左右交替。保留点射、蓄力和松手触发。'],
    'zh-Hant': ['半自動連發', '使用半自動武器時按住扳機可連續射擊，雙持時左右交替。保留點放、蓄力和放開扳機時的動作。'],
  },
  AllDualWield: {
    en: ['Dual Wield All Weapons', 'Pick up a matching weapon to dual wield. The Sword and PhysGun stay single. Turn this off to restore the original restrictions.'],
    'zh-Hans': ['全武器双持', '剑和物理枪只能单持。其他武器按原版方式拾取同款副手，关闭后恢复原版限制。'],
    'zh-Hant': ['全武器雙持', '刀和物理槍只能單持。其他武器可撿起同款武器來雙持，關閉後恢復原有限制。'],
  },
  AllWeaponsADS: {
    en: ['Aim with All Weapons', 'Aim down sights with any weapon. Hip fire keeps your configured accuracy. Aiming still hides the normal crosshair.'],
    'zh-Hans': ['全武器可瞄准', '允许所有武器瞄准。取消腰射精度惩罚，散布沿用当前设置。普通准星仍会隐藏。'],
    'zh-Hant': ['全武器可瞄準', '所有武器都能瞄準。取消腰射精準度懲罰，散布沿用目前設定。一般準星仍會隱藏。'],
  },
  DamageTaken: {
    en: ['Player Damage Taken', 'Adjust incoming damage from 0% to 800%. At 0% you are invulnerable. Turn this off to restore normal damage.'],
    'zh-Hans': ['玩家承受伤害比例', '将玩家承受的伤害调至 0% 至 800%。调至 0% 时无敌，关闭后恢复原版伤害。'],
    'zh-Hant': ['玩家承受傷害比例', '調整玩家承受的傷害，範圍為 0% 至 800%。設為 0% 時無敵，關閉後恢復原本的傷害。'],
  },
};

function optionText(id, culture = 'en') {
  const [display, description] = options[id][culture];
  return { id, display, description };
}

function retained(s, labels) {
  const flags = [s.cloakFire, s.cloakInteract, s.cloakGrenade, s.cloakHostage, s.cloakMelee];
  return labels.filter((_, i) => flags[i]);
}

// The stock popup has room for fifteen lines at 18 pt. Keep the progression
// consequence next to the confirmation buttons, even with all options on.
function noticeText(s, culture = 'en') {
  const tc = culture === 'zh-Hant';
  const toggle = flag => culture === 'en' ? (flag ? 'on' : 'off') :
    tc ? (flag ? '開' : '關') : (flag ? '开' : '关');
  const version = 'v' + modVersion;
  const focus = s.focusWorldPercent + '%', player = s.focusPlayerPercent + '%';
  const record = toggle(s.saveCheats), extras = toggle(s.unlockExtras), skip = toggle(s.skipStartup);
  if (culture === 'en') {
    const cloak = retained(s, ['fire', 'use', 'throw', 'grab', 'melee']);
    const pattern = s.shotgunDisk ? `${s.shotgunDiskDiameter} m disk at 25 m` : `${s.shotgunSpread}x random spread`;
    return [
      `Combat Customizer ${version}   /   Build 15205727`,
      'Dual wield matching weapons except Sword and PhysGun',
      'Hold to Fire repeats shots and alternates dual weapons',
      'Aim with all weapons without a hip-fire penalty',
      `Focus   World ${focus}   Player and actions ${player}`,
      'Start at 0.5x   Walk to 3x in 2 s   Sprint to 5x in 3 s',
      `Reload ${s.normalReloadSpeed}x   Focus ${s.focusReloadSpeed}x   Swap ${s.weaponSwitchSpeed}x   Melee ${s.meleeSpeed}x`,
      `Shotgun   ${s.pellets} pellets   Pump ${s.pumpSpeed}x   ${pattern}`,
      `Other guns   Spread ${s.zeroSpread ? 'off' : 'on'}   Falloff ${s.playerNoDistanceFalloff ? 'off' : 'on'}   Reserve ${reserveLimit}`,
      `Weapon recoil ${s.firstPersonRecoilScale}x   Camera kick and shake ${toggle(!s.zeroRecoil)}`,
      cloak.length ? 'Keep cloak on ' + cloak.join(', ') : 'Default cloak restrictions',
      'Damage taken 0% to 800%   Invulnerable at 0%',
      `Save cheats ${record}   Unlock extras ${extras}   Skip intro ${skip}`,
      'Enable cheats? This changes how progress is saved.',
      s.rageRecords ? 'Clears count as Rage Mode at any difficulty.' : 'Only Easy progress is saved. No higher unlocks.',
    ].join('\n');
  }
  const cloak = retained(s, tc ? ['開火', '互動', '投擲', '挾持', '近戰'] : ['开火', '互动', '投雷', '挟持', '近战']);
  const disk = s.shotgunDisk ? `25 米處圓盤直徑 ${s.shotgunDiskDiameter} 米` : `隨機散布 ${s.shotgunSpread}×`;
  if (tc) return [
    `戰鬥自訂 ${version}   ·   遊戲 15205727`,
    '全武器雙持   撿起同款武器，刀和物理槍除外',
    '半自動連發   按住扳機連發，雙持時左右交替',
    '全武器可瞄準   取消腰射精準度懲罰',
    `專注   世界 ${focus}   玩家 ${player}   動作跟隨玩家`,
    '起步 0.5×   步行 2 秒達 3×   衝刺 3 秒達 5×',
    `換彈   平時 ${s.normalReloadSpeed}×   專注 ${s.focusReloadSpeed}×   切換 ${s.weaponSwitchSpeed}×   近戰 ${s.meleeSpeed}×`,
    `霰彈 ${s.pellets} 粒   退膛 ${s.pumpSpeed}×   ${disk}`,
    `其他槍械${s.zeroSpread ? '零散布' : '原版散布'}   距離傷害${s.playerNoDistanceFalloff ? '不衰減' : '正常衰減'}   備彈上限 ${reserveLimit}`,
    `槍身後座力 ${s.firstPersonRecoilScale}×   鏡頭後座力與震動${s.zeroRecoil ? '關閉' : '保留'}`,
    cloak.length ? `${cloak.join('、')}時保持隱身` : '隱身解除條件沿用原版',
    '玩家承傷可調 0% 至 800%   0% 時無敵',
    `記住作弊 ${record}   額外解鎖 ${extras}   跳過片頭 ${skip}`,
    '確定啟用作弊？這會影響進度儲存方式。',
    s.rageRecords ? '所有難度的通關都會記為「狂怒模式」。' : '只儲存簡單難度進度，無法解鎖更高難度。',
  ].join('\n');
  const pattern = s.shotgunDisk ? `25 米处圆盘直径 ${s.shotgunDiskDiameter} 米` : `随机散布 ${s.shotgunSpread}×`;
  return [
    `战斗自定义 ${version}   ·   游戏 15205727`,
    '全武器双持   拾取同款副手，剑和物理枪除外',
    '半自动连发   按住扳机连发，双持时左右交替',
    '全武器可瞄准   取消腰射精度惩罚',
    `专注   世界 ${focus}   玩家 ${player}   动作随玩家`,
    '起步 0.5×   步行 2 秒达 3×   冲刺 3 秒达 5×',
    `换弹   平时 ${s.normalReloadSpeed}×   专注 ${s.focusReloadSpeed}×   切枪 ${s.weaponSwitchSpeed}×   近战 ${s.meleeSpeed}×`,
    `霰弹 ${s.pellets} 粒   泵动 ${s.pumpSpeed}×   ${pattern}`,
    `其他枪械${s.zeroSpread ? '零散布' : '原版散布'}   距离伤害${s.playerNoDistanceFalloff ? '不衰减' : '正常衰减'}   备弹上限 ${reserveLimit}`,
    `枪身后坐 ${s.firstPersonRecoilScale}×   镜头后坐与震动${s.zeroRecoil ? '关闭' : '保留'}`,
    cloak.length ? `${cloak.join('、')}时保持隐身` : '隐身解除条件沿用原版',
    '玩家承伤可调 0% 至 800%   0% 时无敌',
    `记住作弊 ${record}   额外解锁 ${extras}   跳过片头 ${skip}`,
    '确定启用作弊？这会影响进度保存方式。',
    s.rageRecords ? '所有难度的通关都会记为「狂暴模式」。' : '只保存简单难度进度，不保存更高难度解锁。',
  ].join('\n');
}

function localizedStrings(settings, culture) {
  const rows = new Map([[noticeKey, noticeText(settings, culture)]]);
  for (const id of Object.keys(options)) {
    const { display, description } = optionText(id, culture);
    rows.set(id + '.Name', display);
    rows.set(id + '.Description', description);
  }
  return rows;
}

module.exports = { modVersion, namespace, noticeKey, noticeText, optionText, localizedStrings };
