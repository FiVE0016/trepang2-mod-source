'use strict';

// Optional release packaging only. Building the mod itself does not need npm.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const esbuild = require('esbuild');

const root = path.resolve(__dirname, '..');
const dest = path.resolve(process.argv[2] || path.join(root, 'outputs', 'editor'));
const inspector = path.resolve(process.argv[3] || path.join(root, 'outputs', 'inspector'));
const entry = path.join(root, 'work', 'upgrade-configurable.cjs');

async function bundle() {
  assert(!fs.existsSync(dest), 'Choose a new directory for the editor.');
  for (const filename of ['Inspect.dll', 'Inspect.runtimeconfig.json', 'CUE4Parse.dll', 'THIRD-PARTY-NOTICES.txt', 'licenses'])
    assert(fs.existsSync(path.join(inspector, filename)), filename);
  const result = await esbuild.build({
    absWorkingDir: root, entryPoints: [entry], bundle: true, platform: 'node', format: 'cjs',
    target: 'node24', minify: true, sourcemap: false, write: false,
    plugins: [{ name: 'release-inputs', setup(build) {
      build.onLoad({ filter: /\.cjs$/ }, args => {
        const work = path.dirname(args.path);
        const relative = path.relative(work, path.join(root, 'tools', 'pak.js')).split(path.sep).join('/');
        const data = fs.readFileSync(args.path, 'utf8')
          .replaceAll("require(path.join(oldWork, 'pak.js'))", 'require(' + JSON.stringify(relative) + ')')
          .replaceAll("fs.readFileSync(path.join(__dirname, 'assets', 'stock-animations.txt'), 'utf8')",
            () => JSON.stringify(fs.readFileSync(path.join(root, 'work/assets/stock-animations.txt'), 'utf8')))
          .replaceAll('require.main === module', args.path === entry ? 'true' : 'false')
          .replaceAll('__dirname', "require('node:path').join(__dirname, 'work')");
        return { loader: 'js', contents: data };
      });
    }}],
  });
  assert.equal(result.outputFiles.length, 1);
  const code = result.outputFiles[0].contents;
  fs.mkdirSync(path.join(dest, 'config'), { recursive: true });
  // Start with built-in defaults even when the packager has a personal profile.
  fs.writeFileSync(path.join(dest, 'config', 'trepang2-mod.json'), '{}\n');
  fs.writeFileSync(path.join(dest, 'CombatCustomizer.cjs'), code);
  for (const name of ['Trepang2-Mod-Config.cmd', 'Trepang2-Mod-Config.ps1']) {
    fs.copyFileSync(path.join(root, name), path.join(dest, name));
  }
  fs.cpSync(inspector, path.join(dest, 'tools/inspect'), { recursive: true });
  console.log('Editor staged in', dest);
}
bundle().catch(err => { console.error(err.message); process.exitCode = 1; });
