'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const appId = '1164940';
const pakName = 'CPPFPS-WindowsNoEditor.pak';
const message = (zh, en) => (process.env.TREPANG2_UI_LANG ||
  Intl.DateTimeFormat().resolvedOptions().locale).toLowerCase().startsWith('zh') ? zh : en;

function steamRoot() {
  if (process.platform === 'win32') {
    try {
      const out = execFileSync(path.join(process.env.SystemRoot, 'System32', 'reg.exe'),
        ['query', 'HKCU\\Software\\Valve\\Steam', '/v', 'SteamPath'], { encoding: 'utf8', windowsHide: true, stdio: ['ignore','pipe','ignore'] });
      const key = out.match(/SteamPath\s+REG_SZ\s+(.+)/i);
      if (key) return key[1].trim();
    } catch { /* Steam may not have written a per-user registry key. */ }
  }
  return path.join(process.env['ProgramFiles(x86)'] || process.env.ProgramFiles || 'C:/Program Files (x86)', 'Steam');
}

function read(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch { return ''; }
}

function resolvePaks(override = process.env.TREPANG2_PAK_DIR, root) {
  if (override) return path.resolve(override);
  root ??= steamRoot();
  const libraries = new Set([root]);
  for (const dir of ['steamapps', 'config']) {
    const data = read(path.join(root, dir, 'libraryfolders.vdf'));
    for (const item of data.matchAll(/^\s*"(?:path|\d+)"\s+"([^"]+)"/gmi)) {
      const name = item[1].replace(/\\\\/g, '\\');
      if (path.isAbsolute(name)) libraries.add(name);
    }
  }
  for (const library of libraries) {
    const steamapps = path.join(library, 'steamapps');
    const acf = read(path.join(steamapps, 'appmanifest_' + appId + '.acf'));
    const folder = acf.match(/"installdir"\s+"([^"/\\]+)"/i)?.[1] || 'Trepang2';
    if (folder === '.' || folder === '..') continue;
    const paks = path.join(steamapps, 'common', folder, 'CPPFPS', 'Content', 'Paks');
    if (fs.existsSync(path.join(paks, pakName))) return paks;
  }
  return path.join(root, 'steamapps', 'common', 'Trepang2', 'CPPFPS', 'Content', 'Paks');
}

function checkGame(stock, install = false) {
  if (!fs.existsSync(stock) || !fs.statSync(stock).isFile()) {
    throw new Error(message('找不到原版游戏包，请在配置器中选择游戏的 Paks 文件夹。',
      'Game data not found. Select the Trepang2 Paks folder in the editor.') + '\n' + stock);
  }
  const manifest = path.resolve(path.dirname(stock), '../../../../../appmanifest_' + appId + '.acf');
  if (install || fs.existsSync(manifest)) {
    const acf = read(manifest);
    if (!/"buildid"\s+"15205727"/i.test(acf)) {
      throw new Error(message('未能确认 Steam 版游戏为 Build 15205727，请检查安装位置及版本。',
        'Could not verify Steam build 15205727. Check your game folder and version.'));
    }
  }
}

module.exports = { resolvePaks, checkGame, message };
