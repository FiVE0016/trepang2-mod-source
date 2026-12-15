# Trepang2 mod source · 战斗自定义源码

Windows x64 · Steam build `15205727` · Node.js 24 · .NET 10 SDK

This source tree contains a configurable gameplay mod, a bilingual Windows settings editor, an Unreal package inspector and a separate intelligence viewer. Build against your own Steam installation of Trepang2. Builds read the original game data and write new files under `outputs/`.

这个项目提供游戏参数补丁、中英文配置器、资源检查器和独立的情报查看补丁。构建需要本机已安装的对应 Steam 版本。默认构建只读取游戏数据，将结果写到 `outputs/`。

## Build · 构建

Run these commands in PowerShell from the repository root. 在仓库根目录的 PowerShell 中执行。

```powershell
dotnet build tools/inspect/Inspect.csproj
node work/upgrade-configurable.cjs
```

- The first command restores the inspector dependencies. The second builds the mod and verifies its contents. If Steam detection fails, set `TREPANG2_PAK_DIR` to the folder containing `CPPFPS-WindowsNoEditor.pak`.
- 第一步还原依赖并编译检查器，第二步构建并校验补丁。若未能识别 Steam 库，可将环境变量 `TREPANG2_PAK_DIR` 指向包含 `CPPFPS-WindowsNoEditor.pak` 的文件夹。
- Open `Trepang2-Mod-Config.cmd` after building the inspector to choose Chinese or English and adjust the settings. The mod follows the in-game language. The editor writes a local profile when you save. The command below reads that profile.
- 编译检查器后运行 `Trepang2-Mod-Config.cmd`，可切换中文或英文并调整参数。游戏内文字跟随游戏语言。保存配置后，可用下方命令读取本地设置重新构建。

```powershell
node work/upgrade-configurable.cjs --config config/trepang2-mod.json
```

## Installation · 安装

**Back up your saves first.** The defaults unlock extras and record missions cleared with cheats as Rage Mode clears. Uninstalling the mod cannot undo saved progress.

**请先备份存档。** 默认设置会解锁额外内容，并将作弊通关记为狂暴模式。卸载补丁不会撤销已写入存档的进度。

With the game closed, copy only `outputs/CheatsAndRageCompletion_Configurable_P.pak` into `Trepang2/CPPFPS/Content/Paks`. Keep one copy of this mod. Remove that file with the game closed to uninstall. Leave the original game PAK in place.

退出游戏后，将上述成品文件复制到游戏的 `CPPFPS/Content/Paks` 目录。同一个补丁只保留一份。卸载时退出游戏，移走该文件即可。请保留原版游戏包，中间构建文件也无需安装。

## Optional targets · 可选构建

- `node work/build-intel-reader.cjs` builds `outputs/Trepang2_IntelReader_P.pak` independently. 该独立补丁允许预览情报条目，保留原版收集进度。
- To package the editor, run the following commands using fresh output folders. Keep all dependency notices with the packaged tool. 打包编辑器时使用新的输出目录，保留所有依赖声明和许可。打包后运行编辑器需要 Node.js 24 和 Windows x64 版 .NET 10 运行时。

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts/package-inspector.ps1
npm.cmd install --prefix . --no-save --no-package-lock esbuild@0.25.12
node scripts/bundle-editor.cjs
```

The inspector uses CUE4Parse. See [third-party notices](scripts/inspector-licenses/THIRD-PARTY-NOTICES.txt) for dependencies and their licenses.
