param([switch]$Check)

$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
$backend = Join-Path $root 'CombatCustomizer.cjs'
if (-not [IO.File]::Exists($backend)) { $backend = Join-Path $root 'work\upgrade-configurable.cjs' }
$configPath = Join-Path $root 'config\trepang2-mod.json'

$groups = @(
    @{ Title = @('生存与隐身', 'Cloaking'); Settings = @(
        @{ Key = 'cloakFire'; Label = @('开火时保持隐身', 'Stay cloaked when firing'); Default = $true }
        @{ Key = 'cloakInteract'; Label = @('互动时保持隐身', 'Stay cloaked when interacting'); Default = $true }
        @{ Key = 'cloakGrenade'; Label = @('投掷手雷时保持隐身', 'Stay cloaked when throwing grenades'); Default = $true }
        @{ Key = 'cloakHostage'; Label = @('挟持或抛出敌人时保持隐身', 'Stay cloaked when grabbing or throwing enemies'); Default = $true }
        @{ Key = 'cloakMelee'; Label = @('近战时保持隐身', 'Stay cloaked during melee attacks'); Default = $true }
    ) }
    @{ Title = @('武器反馈与专注', 'Weapon feedback and Focus'); Settings = @(
        @{ Key = 'zeroRecoil'; Label = @('关闭瞄准后坐力和镜头震动', 'Disable aim recoil and camera shake'); Default = $true }
        @{ Key = 'firstPersonRecoilScale'; Label = @('第一人称枪身后坐倍率', 'First-person weapon recoil (×)'); Default = 1; Min = 0; Max = 2; Step = 0.1; Digits = 2 }
        @{ Key = 'zeroSpread'; Label = @('其他枪械零散布', 'Remove spread for other weapons'); Default = $true }
        @{ Key = 'focusWorldPercent'; Label = @('专注世界速度 (%)', 'World speed in Focus (%)'); Default = 1; Min = 0.01; Max = 100; Step = 0.01; Digits = 2 }
        @{ Key = 'focusPlayerPercent'; Label = @('专注玩家速度 (%)', 'Player speed in Focus (%)'); Default = 50; Min = 1; Max = 200; Step = 1; Digits = 2 }
    ) }
    @{ Title = @('武器参数', 'Weapon settings'); Settings = @(
        @{ Key = 'playerNoDistanceFalloff'; Label = @('取消玩家枪械距离伤害衰减', 'Disable damage falloff for player weapons'); Default = $true }
        @{ Key = 'pumpSpeed'; Label = @('霰弹枪泵动倍率', 'Shotgun pump speed (×)'); Default = 6; Min = 1; Max = 12; Step = 0.1; Digits = 2 }
        @{ Key = 'pellets'; Label = @('霰弹枪每发弹丸数', 'Pellets per shell'); Default = 72; Min = 1; Max = 128; Step = 1; Digits = 0 }
        @{ Key = 'shotgunDisk'; Label = @('霰弹枪均匀实心圆盘散布', 'Spread pellets evenly across a disk'); Default = $true }
        @{ Key = 'shotgunDiskDiameter'; Label = @('圆盘直径（25 米处，单位米）', 'Disk diameter at 25 m (m)'); Default = 2; Min = 0.25; Max = 10; Step = 0.05; Digits = 2 }
        @{ Key = 'shotgunSpread'; Label = @('随机散布倍率（关闭圆盘时）', 'Random spread with disk off (×)'); Default = 2; Min = 0; Max = 8; Step = 0.1; Digits = 2 }
        @{ Key = 'normalReloadSpeed'; Label = @('普通换弹倍率', 'Normal reload speed (×)'); Default = 4; Min = 0.5; Max = 8; Step = 0.1; Digits = 2 }
        @{ Key = 'focusReloadSpeed'; Label = @('专注换弹倍率', 'Reload speed in Focus (×)'); Default = 2; Min = 0.5; Max = 8; Step = 0.1; Digits = 2 }
        @{ Key = 'weaponSwitchSpeed'; Label = @('切枪速度倍率', 'Weapon switch speed (×)'); Default = 3; Min = 1; Max = 8; Step = 0.1; Digits = 2 }
        @{ Key = 'meleeSpeed'; Label = @('近战速度倍率', 'Melee speed (×)'); Default = 4; Min = 1; Max = 8; Step = 0.1; Digits = 2 }
    ) }
    @{ Title = @('作弊与通关记录', 'Cheats and progression'); Settings = @(
        @{ Key = 'skipStartup'; Label = @('启动时直进主菜单', 'Skip to the main menu on startup'); Default = $true }
        @{ Key = 'saveCheats'; Label = @('记住作弊选项', 'Remember cheat settings'); Default = $true }
        @{ Key = 'unlockExtras'; Label = @('解锁额外内容', 'Unlock extras'); Default = $true }
        @{ Key = 'rageRecords'; Label = @('作弊通关记为狂暴', 'Record clears with cheats as Rage Mode'); Default = $true }
    ) }
)
$settings = @($groups | ForEach-Object { $_.Settings })

# The editor preference stays on this PC. Only gameplay settings go into the shareable profile.
$languages = @('zh-CN', 'en')
$state = @{
    Language = [int]((Get-UICulture).TwoLetterISOLanguageName -ne 'zh')
    Paks = ''
    Process = $null
    Output = $null
    Errors = $null
    Install = $false
    Details = ''
    Status = ''
    Failed = $false
}
$preferences = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'Trepang2CombatCustomizer\editor.json'
$strings = @{
    Title = @('战斗自定义', 'Combat Customizer')
    Hint = @('Trepang2 · Build 15205727     调整参数后可生成 PAK。请退出游戏后再应用。', 'Trepang2 · Build 15205727     Build a PAK with your settings. Close the game before applying it.')
    Language = @('界面语言', 'Editor language')
    LanguageHelp = @('此选项只影响配置器。游戏内文字跟随游戏语言。', 'This changes the editor only. The mod follows the in-game language.')
    SpeedHelp = @('1 倍对应原版速度。专注换弹也以原版普通换弹速度为基准。', '1× is the original speed outside Focus, including for the Focus reload setting.')
    focusReloadSpeed = @('1 倍等于原版不开专注的换弹速度。', '1× is the original reload speed outside Focus.')
    firstPersonRecoilScale = @('1 倍保留原版枪身动作，0 倍关闭这层动作。', '1× keeps the original weapon movement. Set this to 0 to disable it.')
    focusPlayerPercent = @('100% 等于不开专注时的速度。', '100% is the normal player speed outside Focus.')
    focusWorldPercent = @('100% 等于不开专注时的速度。0.01% 为试验值，极低速度下部分计时可能停滞。', '100% is normal world speed. The 0.01% setting is experimental. Some timers may stall at very low speeds.')
    Folder = @('游戏 Paks 文件夹', 'Game Paks folder')
    Auto = @('自动检测', 'Auto-detect')
    Browse = @('选择文件夹…', 'Browse…')
    ChooseFolder = @('请选择包含 CPPFPS-WindowsNoEditor.pak 的文件夹。', 'Select the folder that contains CPPFPS-WindowsNoEditor.pak.')
    FolderHint = @('可手动选择 Trepang2\CPPFPS\Content\Paks。', 'If needed, browse to Trepang2\CPPFPS\Content\Paks.')
    FolderReset = @('已恢复自动检测游戏路径。', 'The editor will detect the game folder automatically.')
    FolderSelected = @('已选择游戏 Paks 文件夹。', 'Game Paks folder selected.')
    InvalidFolder = @('未找到 CPPFPS-WindowsNoEditor.pak。请检查所选文件夹。', 'CPPFPS-WindowsNoEditor.pak was not found. Check your game folder.')
    PrefsRead = @('无法读取本机偏好。已使用系统语言和自动检测。', 'Could not read editor preferences. Using the system language and automatic game detection.')
    PrefsWrite = @('无法保存本机偏好。此次选择仅在本次打开期间生效。', 'Could not save editor preferences. Your selection will last for this session.')
    Reset = @('恢复默认', 'Reset settings')
    Save = @('保存配置', 'Save settings')
    Build = @('生成 PAK', 'Build PAK')
    Install = @('应用到游戏', 'Apply to game')
    Details = @('查看详情', 'View details')
    DetailsTitle = @('操作详情', 'Details')
    BuildBusy = @('正在生成并校验 PAK…', 'Building and verifying the PAK…')
    BuildDone = @('PAK 已生成并校验，可在 outputs 文件夹找到。', 'PAK built and verified. Find it in the outputs folder.')
    InstallDone = @('已生成并安装。下次启动游戏时生效。', 'PAK built and installed. Changes take effect the next time you start the game.')
    Failed = @('构建或安装失败。点击「查看详情」查看原因。', 'Build or installation failed. Select View details to find out why.')
    ResetDone = @('已恢复默认参数。点击「保存配置」可保留这些更改。', 'Defaults restored. Select Save settings to keep these changes.')
    SaveDone = @('参数已保存。', 'Settings saved.')
    SaveError = @('无法保存配置。点击「查看详情」查看原因。', 'Could not save settings. Select View details to find out why.')
    ReadError = @('无法读取已保存的参数，已显示默认值。点击「查看详情」查看原因。', 'Could not read the saved settings. Showing defaults. Select View details to find out why.')
    GameRunning = @('配置已保存。请完全退出游戏，然后再次点击「应用到游戏」。', 'Settings saved. Close the game completely, then select Apply to game again.')
    MissingScript = @('找不到构建脚本。请解压完整的配置器后再运行。', 'The build script is missing. Extract the entire editor package before running it.')
    MissingNode = @('找不到 Node.js。请安装 Node.js 24 并重新打开配置器。', 'Node.js was not found. Install Node.js 24 and reopen the editor.')
    InvalidProfile = @('配置文件必须是 JSON 对象。', 'The settings file must be a JSON object.')
    Boolean = @('配置项 {0} 必须是布尔值。', '{0} must be true or false.')
    Number = @('配置项 {0} 必须是数字。', '{0} must be a number.')
    Range = @('配置项 {0} 的范围为 {1} 到 {2}。', '{0} must be between {1} and {2}.')
    Integer = @('配置项 {0} 必须是整数。', '{0} must be a whole number.')
}

function Get-UiText([string]$Key) {
    return $strings[$Key][$state.Language]
}

function Get-ConfigValue($Saved, $Setting) {
    $name = $Setting.Key
    if ($null -eq $Saved) { return $Setting.Default }
    $property = $Saved.PSObject.Properties[$name]
    if ($null -eq $property) { return $Setting.Default }
    $value = $property.Value
    if (-not $Setting.ContainsKey('Min')) {
        if ($value -isnot [bool]) { throw ((Get-UiText 'Boolean') -f $name) }
        return $value
    }
    if ($value -isnot [System.ValueType] -or $value -is [bool]) { throw ((Get-UiText 'Number') -f $name) }
    if ([decimal]$value -lt $Setting.Min -or [decimal]$value -gt $Setting.Max) {
        throw ((Get-UiText 'Range') -f $name, $Setting.Min, $Setting.Max)
    }
    if ($Setting.Digits -eq 0 -and ([decimal]$value % 1) -ne 0) { throw ((Get-UiText 'Integer') -f $name) }
    return [decimal]$value
}

if ($Check) {
    if ($settings.Count -ne 24 -or ($settings.Key | Select-Object -Unique).Count -ne $settings.Count) {
        throw '配置项定义不完整。'
    }
    foreach ($pair in @($groups | ForEach-Object { ,$_.Title }) + @($settings | ForEach-Object { ,$_.Label }) + @($strings.Values)) {
        if ($pair.Count -ne $languages.Count -or -not $pair[0] -or -not $pair[1]) { throw 'Incomplete translation.' }
    }
    $saved = [pscustomobject]@{ invulnerable = $false; pumpSpeed = 6.25; pellets = 72 }
    foreach ($setting in $settings) { $null = Get-ConfigValue $saved $setting }
    $recoil = $settings | Where-Object { $_.Key -eq 'firstPersonRecoilScale' }
    if ((Get-ConfigValue $saved $recoil) -ne 1) { throw '旧配置应沿用原版枪身后坐倍率。' }
    $weaponSwitch = $settings | Where-Object { $_.Key -eq 'weaponSwitchSpeed' }
    if ((Get-ConfigValue $saved $weaponSwitch) -ne 3) { throw '旧配置应采用 3 倍切枪速度。' }
    if ((Get-ConfigValue ([pscustomobject]@{ weaponSwitchSpeed = 4.25 }) $weaponSwitch) -ne 4.25) {
        throw '切枪速度倍率应保留小数。'
    }
    $melee = $settings | Where-Object { $_.Key -eq 'meleeSpeed' }
    if ((Get-ConfigValue $saved $melee) -ne 4 -or
        (Get-ConfigValue ([pscustomobject]@{ meleeSpeed = 2.75 }) $melee) -ne 2.75) {
        throw '近战速度倍率的默认值或小数设置有误。'
    }
    $focusWorld = $settings | Where-Object { $_.Key -eq 'focusWorldPercent' }
    $focusPlayer = $settings | Where-Object { $_.Key -eq 'focusPlayerPercent' }
    if ((Get-ConfigValue $saved $focusWorld) -ne 1 -or
        (Get-ConfigValue $saved $focusPlayer) -ne 50 -or
        (Get-ConfigValue ([pscustomobject]@{ focusWorldPercent = 0.01 }) $focusWorld) -ne 0.01 -or
        (Get-ConfigValue ([pscustomobject]@{ focusPlayerPercent = 200 }) $focusPlayer) -ne 200) {
        throw '专注速度范围或默认值有误。'
    }
    Write-Output 'Config definitions OK.'
    return
}

function Save-JsonFile([string]$Path, $Values) {
    $directory = Split-Path -Parent $Path
    $null = [IO.Directory]::CreateDirectory($directory)
    $temp = Join-Path $directory ('.settings-' + [Guid]::NewGuid().ToString('N') + '.tmp')
    try {
        [IO.File]::WriteAllText($temp, (($Values | ConvertTo-Json) + [Environment]::NewLine), [Text.UTF8Encoding]::new($false))
        if ([IO.File]::Exists($Path)) { [IO.File]::Replace($temp, $Path, [NullString]::Value) }
        else { [IO.File]::Move($temp, $Path) }
    } finally { if ([IO.File]::Exists($temp)) { [IO.File]::Delete($temp) } }
}

function Save-EditorPreferences {
    try {
        Save-JsonFile $preferences ([ordered]@{ language = $languages[$state.Language]; paks = $state.Paks })
    } catch { Show-Status 'PrefsWrite' $true }
}

try {
    if ([IO.File]::Exists($preferences)) {
        $prefs = Get-Content -LiteralPath $preferences -Raw -Encoding UTF8 | ConvertFrom-Json
        if ($prefs.language -cnotin $languages -or $prefs.paks -isnot [string]) { throw 'Invalid editor preferences.' }
        $state.Language = [array]::IndexOf($languages, [string]$prefs.language)
        $state.Paks = $prefs.paks
    }
} catch {
    $state.Status = 'PrefsRead'
    $state.Failed = $true
}

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
[Windows.Forms.Application]::EnableVisualStyles()
[Windows.Forms.Application]::SetCompatibleTextRenderingDefault($false)

$form = New-Object Windows.Forms.Form
$form.Font = [Drawing.Font]::new('Segoe UI', 10)
$form.AutoScaleMode = 'None'
$form.StartPosition = 'CenterScreen'
$form.BackColor = [Drawing.Color]::FromArgb(244, 246, 248)
# Keep a readable minimum content width and scroll if the work area is smaller.
$scale = [Math]::Max(1.0, $form.Font.Height / 18.0)
function ConvertTo-Pixel([int]$Length) { return [int][Math]::Ceiling($Length * $scale) }
$width = ConvertTo-Pixel 884
$height = ConvertTo-Pixel 730
$screen = [Windows.Forms.Screen]::FromPoint([Windows.Forms.Cursor]::Position).WorkingArea
$form.MinimumSize = [Drawing.Size]::new(460, 360)
$form.ClientSize = [Drawing.Size]::new([Math]::Min($screen.Width - 48, $width + 24), [Math]::Min($screen.Height - 64, $height))

$viewport = New-Object Windows.Forms.Panel
$viewport.Dock = 'Fill'
$viewport.AutoScroll = $true
$form.Controls.Add($viewport)
$main = New-Object Windows.Forms.TableLayoutPanel
$main.Padding = [Windows.Forms.Padding]::new(18, 12, 18, 12)
$main.Size = [Drawing.Size]::new($width, $height)
$main.RowCount = 5
$main.ColumnCount = 1
foreach ($h in @(40, 30)) { $null = $main.RowStyles.Add([Windows.Forms.RowStyle]::new('Absolute', (ConvertTo-Pixel $h))) }
$null = $main.RowStyles.Add([Windows.Forms.RowStyle]::new('Percent', 100))
foreach ($h in @(42, 48)) { $null = $main.RowStyles.Add([Windows.Forms.RowStyle]::new('Absolute', (ConvertTo-Pixel $h))) }
$viewport.Controls.Add($main)
$viewport.Add_Resize({
    $main.Width = [Math]::Max($width, $viewport.ClientSize.Width)
    $main.Height = [Math]::Max($height, $viewport.ClientSize.Height)
})

$header = New-Object Windows.Forms.TableLayoutPanel
$header.ColumnCount = 3
$header.RowCount = 1
$header.Dock = 'Fill'
$header.Margin = [Windows.Forms.Padding]::Empty
$null = $header.ColumnStyles.Add([Windows.Forms.ColumnStyle]::new('Percent', 100))
foreach ($w in @(160, 142)) { $null = $header.ColumnStyles.Add([Windows.Forms.ColumnStyle]::new('Absolute', (ConvertTo-Pixel $w))) }
$main.Controls.Add($header, 0, 0)
$title = New-Object Windows.Forms.Label
$title.Font = [Drawing.Font]::new('Segoe UI', 18, [Drawing.FontStyle]::Bold)
$title.Dock = 'Fill'
$title.TextAlign = 'MiddleLeft'
$header.Controls.Add($title, 0, 0)
$languageLabel = New-Object Windows.Forms.Label
$languageLabel.TextAlign = 'MiddleRight'
$languageLabel.Dock = 'Fill'
$header.Controls.Add($languageLabel, 1, 0)
$language = New-Object Windows.Forms.ComboBox
$language.DropDownStyle = 'DropDownList'
$language.Anchor = 'Left,Right'
$language.Items.AddRange([object[]]@('简体中文', 'English'))
$language.SelectedIndex = $state.Language
$header.Controls.Add($language, 2, 0)
$subtitle = New-Object Windows.Forms.Label
$subtitle.Dock = 'Fill'
$subtitle.TextAlign = 'MiddleLeft'
$main.Controls.Add($subtitle, 0, 1)

$panes = New-Object Windows.Forms.TableLayoutPanel
$panes.Dock = 'Fill'
$panes.ColumnCount = 2
$panes.RowCount = 3
for ($i = 0; $i -lt 2; $i++) { $null = $panes.ColumnStyles.Add([Windows.Forms.ColumnStyle]::new('Percent', 50)) }
foreach ($h in @(29, 35, 36)) { $null = $panes.RowStyles.Add([Windows.Forms.RowStyle]::new('Percent', $h)) }
$main.Controls.Add($panes, 0, 2)

function Add-Group([int]$Column, [int]$Row, [int]$Span = 1) {
    $box = New-Object Windows.Forms.GroupBox
    $box.Dock = 'Fill'
    $box.Margin = [Windows.Forms.Padding]::new(4, 5, 6, 4)
    $box.Padding = [Windows.Forms.Padding]::new(11, 7, 11, 7)
    $box.BackColor = [Drawing.Color]::White
    $panes.Controls.Add($box, $Column, $Row)
    $panes.SetRowSpan($box, $Span)
    return $box
}

function Add-Button($Panel) {
    $button = New-Object Windows.Forms.Button
    $button.AutoSize = $true
    $button.MinimumSize = [Drawing.Size]::new((ConvertTo-Pixel 115), (ConvertTo-Pixel 34))
    $button.Margin = [Windows.Forms.Padding]::new(3, 3, 6, 3)
    $Panel.Controls.Add($button)
    return $button
}

$tooltip = New-Object Windows.Forms.ToolTip
$folder = Add-Group 0 0
$location = New-Object Windows.Forms.TableLayoutPanel
$location.Dock = 'Fill'
$location.ColumnCount = 1
$location.RowCount = 3
$null = $location.RowStyles.Add([Windows.Forms.RowStyle]::new('Absolute', (ConvertTo-Pixel 32)))
$null = $location.RowStyles.Add([Windows.Forms.RowStyle]::new('Percent', 100))
$null = $location.RowStyles.Add([Windows.Forms.RowStyle]::new('Absolute', (ConvertTo-Pixel 43)))
$folder.Controls.Add($location)
$directoryBox = New-Object Windows.Forms.TextBox
$directoryBox.ReadOnly = $true
$directoryBox.Font = [Drawing.Font]::new('Segoe UI', 9)
$directoryBox.Dock = 'Fill'
$location.Controls.Add($directoryBox, 0, 0)
$folderHint = New-Object Windows.Forms.Label
$folderHint.Dock = 'Fill'
$folderHint.TextAlign = 'MiddleLeft'
$location.Controls.Add($folderHint, 0, 1)
$pathButtons = New-Object Windows.Forms.FlowLayoutPanel
$pathButtons.Dock = 'Fill'
$pathButtons.Margin = [Windows.Forms.Padding]::Empty
$location.Controls.Add($pathButtons, 0, 2)
$browse = Add-Button $pathButtons
$auto = Add-Button $pathButtons

$controls = @{}
$labels = @{}
$boxes = @((Add-Group 0 1), (Add-Group 0 2), (Add-Group 1 0 2), (Add-Group 1 2))
for ($g = 0; $g -lt $groups.Count; $g++) {
    $definition = $groups[$g]
    $rows = New-Object Windows.Forms.TableLayoutPanel
    $rows.Dock = 'Fill'
    $rows.ColumnCount = 2
    $rows.RowCount = $definition.Settings.Count
    $null = $rows.ColumnStyles.Add([Windows.Forms.ColumnStyle]::new('Percent', 100))
    $null = $rows.ColumnStyles.Add([Windows.Forms.ColumnStyle]::new('Absolute', (ConvertTo-Pixel 105)))
    $boxes[$g].Controls.Add($rows)
    for ($row = 0; $row -lt $definition.Settings.Count; $row++) {
        $setting = $definition.Settings[$row]
        $null = $rows.RowStyles.Add([Windows.Forms.RowStyle]::new('Percent', 100 / $rows.RowCount))
        if ($setting.ContainsKey('Min')) {
            $label = New-Object Windows.Forms.Label
            $label.Dock = 'Fill'
            $label.TextAlign = 'MiddleLeft'
            $rows.Controls.Add($label, 0, $row)
            $labels[$setting.Key] = $label
            $control = New-Object Windows.Forms.NumericUpDown
            $control.DecimalPlaces = $setting.Digits
            $control.Minimum = [decimal]$setting.Min
            $control.Maximum = [decimal]$setting.Max
            $control.Increment = [decimal]$setting.Step
            $control.TextAlign = 'Right'
            $control.Anchor = 'Left,Right'
            $control.Margin = [Windows.Forms.Padding]::new(3, 1, 3, 1)
            $rows.Controls.Add($control, 1, $row)
        } else {
            $control = New-Object Windows.Forms.CheckBox
            $control.Dock = 'Fill'
            $rows.Controls.Add($control, 0, $row)
            $rows.SetColumnSpan($control, 2)
            $labels[$setting.Key] = $control
        }
        $controls[$setting.Key] = $control
    }
}

$status = New-Object Windows.Forms.Label
$status.Dock = 'Fill'
$status.TextAlign = 'MiddleLeft'
$main.Controls.Add($status, 0, 3)
$buttons = New-Object Windows.Forms.FlowLayoutPanel
$buttons.Dock = 'Fill'
$buttons.WrapContents = $false
$main.Controls.Add($buttons, 0, 4)
$reset = Add-Button $buttons
$save = Add-Button $buttons
$build = Add-Button $buttons
$install = Add-Button $buttons
$details = Add-Button $buttons
$details.Enabled = $false
$install.FlatStyle = 'Flat'
$install.ForeColor = [Drawing.Color]::White
$install.BackColor = [Drawing.Color]::FromArgb(32, 83, 138)

function Show-Status([string]$Key, [bool]$Failed = $false) {
    $state.Status = $Key
    $state.Failed = $Failed
    $status.Text = if ($Key) { Get-UiText $Key } else { '' }
    $status.ForeColor = if ($Failed) { [Drawing.Color]::FromArgb(153, 33, 37) } else { [Drawing.Color]::FromArgb(51, 70, 87) }
}

function Show-EditorError([string]$Key, [string]$Message) {
    $state.Details = $Message
    $details.Enabled = $true
    Show-Status $Key $true
}

function Update-GameFolder {
    if ($state.Paks) { $directoryBox.Text = $state.Paks }
    else { $directoryBox.Text = Get-UiText 'Auto' }
    $tooltip.SetToolTip($directoryBox, $directoryBox.Text)
    $auto.Enabled = [bool]$state.Paks
}

function Update-EditorText {
    $form.Text = $title.Text = Get-UiText 'Title'
    $subtitle.Text = Get-UiText 'Hint'
    $languageLabel.Text = $language.AccessibleName = Get-UiText 'Language'
    $tooltip.SetToolTip($subtitle, (Get-UiText 'SpeedHelp'))
    $tooltip.SetToolTip($language, (Get-UiText 'LanguageHelp'))
    $folder.Text = Get-UiText 'Folder'
    $folderHint.Text = Get-UiText 'FolderHint'
    $browse.Text = Get-UiText 'Browse'
    $auto.Text = Get-UiText 'Auto'
    Update-GameFolder
    for ($i = 0; $i -lt $groups.Count; $i++) { $boxes[$i].Text = $groups[$i].Title[$state.Language] }
    foreach ($setting in $settings) {
        $key = $setting.Key
        $labels[$key].Text = $setting.Label[$state.Language]
        $controls[$key].AccessibleName = $labels[$key].Text
        if ($strings.ContainsKey($key)) {
            $tooltip.SetToolTip($labels[$key], (Get-UiText $key))
            $tooltip.SetToolTip($controls[$key], (Get-UiText $key))
        }
    }
    $reset.Text = Get-UiText 'Reset'
    $save.Text = Get-UiText 'Save'
    $build.Text = Get-UiText 'Build'
    $install.Text = Get-UiText 'Install'
    $details.Text = Get-UiText 'Details'
    Show-Status $state.Status $state.Failed
}

function Test-GameFolder([string]$Path) {
    return [IO.File]::Exists([IO.Path]::Combine($Path, 'CPPFPS-WindowsNoEditor.pak'))
}

$language.Add_SelectedIndexChanged({
    if ($language.SelectedIndex -lt 0) { return }
    $state.Language = $language.SelectedIndex
    Update-EditorText
    Save-EditorPreferences
})
$browse.Add_Click({
    $picker = New-Object Windows.Forms.FolderBrowserDialog
    $picker.Description = Get-UiText 'ChooseFolder'
    $picker.ShowNewFolderButton = $false
    if ($state.Paks) { $picker.SelectedPath = $state.Paks }
    try {
        if ($picker.ShowDialog($form) -eq [Windows.Forms.DialogResult]::OK) {
            if (-not (Test-GameFolder $picker.SelectedPath)) { Show-Status 'InvalidFolder' $true; return }
            $state.Paks = $picker.SelectedPath
            Update-GameFolder
            Show-Status 'FolderSelected'
            Save-EditorPreferences
        }
    } finally { $picker.Dispose() }
})
$auto.Add_Click({
    $state.Paks = ''
    Update-GameFolder
    Show-Status 'FolderReset'
    Save-EditorPreferences
})

function Set-Controls($Saved) {
    foreach ($setting in $settings) {
        $value = Get-ConfigValue $Saved $setting
        $control = $controls[$setting.Key]
        if ($setting.ContainsKey('Min')) { $control.Value = [decimal]$value }
        else { $control.Checked = [bool]$value }
    }
}

function Save-Config {
    $values = [ordered]@{}
    foreach ($setting in $settings) {
        $control = $controls[$setting.Key]
        if (-not $setting.ContainsKey('Min')) { $values[$setting.Key] = $control.Checked }
        elseif ($setting.Digits -eq 0) { $values[$setting.Key] = [int]$control.Value }
        else { $values[$setting.Key] = $control.Value }
    }
    Save-JsonFile $configPath $values
}

function Set-Building([bool]$Busy) {
    foreach ($control in @($reset, $save, $build, $install, $language, $browse) + @($controls.Values)) { $control.Enabled = -not $Busy }
    $auto.Enabled = (-not $Busy) -and [bool]$state.Paks
    $form.UseWaitCursor = $Busy
}

function Start-Build([bool]$Apply) {
    try {
        Save-Config
        if ($Apply -and (Get-Process -Name 'Trepang2','CPPFPS','CPPFPS-Win64-Shipping' -ErrorAction SilentlyContinue)) {
            Show-Status 'GameRunning' $true
            return
        }
        if ($state.Paks -and -not (Test-GameFolder $state.Paks)) { Show-Status 'InvalidFolder' $true; return }
        if (-not (Test-Path -LiteralPath $backend -PathType Leaf)) { Show-Status 'MissingScript' $true; return }
        $node = Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($null -eq $node) { Show-Status 'MissingNode' $true; return }

        $start = New-Object Diagnostics.ProcessStartInfo
        $start.FileName = $node.Source
        $start.WorkingDirectory = $root
        $start.Arguments = '"' + $backend + '" --config "' + $configPath + '"'
        if ($Apply) { $start.Arguments += ' --install' }
        $start.CreateNoWindow = $true
        $start.UseShellExecute = $false
        $start.EnvironmentVariables['TREPANG2_UI_LANG'] = $languages[$state.Language]
        if ($state.Paks) { $start.EnvironmentVariables['TREPANG2_PAK_DIR'] = $state.Paks }
        $start.RedirectStandardOutput = $true
        $start.RedirectStandardError = $true
        $start.StandardOutputEncoding = [Text.Encoding]::UTF8
        $start.StandardErrorEncoding = [Text.Encoding]::UTF8
        $process = New-Object Diagnostics.Process
        $process.StartInfo = $start
        $null = $process.Start()
        $state.Process = $process
        $state.Install = $Apply
        $state.Output = $process.StandardOutput.ReadToEndAsync()
        $state.Errors = $process.StandardError.ReadToEndAsync()
        $state.Details = ''
        $details.Enabled = $false
        Set-Building $true
        Show-Status 'BuildBusy'
        $timer.Start()
    } catch { Show-EditorError 'Failed' $_.Exception.Message }
}

$timer = New-Object Windows.Forms.Timer
$timer.Interval = 250
$timer.Add_Tick({
    $process = $state.Process
    if ($null -eq $process -or -not $process.HasExited) { return }
    $timer.Stop()
    try {
        $output = $state.Output.GetAwaiter().GetResult()
        $errors = $state.Errors.GetAwaiter().GetResult()
        $state.Details = ($output + [Environment]::NewLine + $errors).Trim()
        $details.Enabled = $state.Details.Length -gt 0
        if ($process.ExitCode -eq 0) {
            if ($state.Install) { Show-Status 'InstallDone' }
            else { Show-Status 'BuildDone' }
        } elseif ($state.Install -and (Get-Process -Name 'Trepang2','CPPFPS','CPPFPS-Win64-Shipping' -ErrorAction SilentlyContinue)) {
            Show-Status 'GameRunning' $true
        } else { Show-Status 'Failed' $true }
    } catch { Show-EditorError 'Failed' $_.Exception.Message }
    finally {
        $process.Dispose()
        $state.Process = $null
        Set-Building $false
    }
})

$reset.Add_Click({ Set-Controls $null; Show-Status 'ResetDone' })
$save.Add_Click({ try { Save-Config; Show-Status 'SaveDone' } catch { Show-EditorError 'SaveError' $_.Exception.Message } })
$build.Add_Click({ Start-Build $false })
$install.Add_Click({ Start-Build $true })
$details.Add_Click({
    $dialog = New-Object Windows.Forms.Form
    $dialog.Text = Get-UiText 'DetailsTitle'
    $dialog.StartPosition = 'CenterParent'
    $dialog.ClientSize = [Drawing.Size]::new(675, 390)
    $log = New-Object Windows.Forms.TextBox
    $log.Multiline = $true
    $log.ReadOnly = $true
    $log.ScrollBars = 'Both'
    $log.WordWrap = $false
    $log.Dock = 'Fill'
    $log.Text = $state.Details -replace '\r?\n', "`r`n"
    $dialog.Controls.Add($log)
    $null = $dialog.ShowDialog($form)
    $dialog.Dispose()
})
$form.Add_FormClosing({
    param($Sender, $Event)
    if ($null -ne $state.Process) { $Event.Cancel = $true }
})

Update-EditorText
try {
    if (Test-Path -LiteralPath $configPath -PathType Leaf) {
        $saved = Get-Content -LiteralPath $configPath -Raw -Encoding UTF8 | ConvertFrom-Json
        if ($saved -isnot [pscustomobject]) { throw (Get-UiText 'InvalidProfile') }
        Set-Controls $saved
    } else { Set-Controls $null }
} catch {
    Set-Controls $null
    Show-EditorError 'ReadError' $_.Exception.Message
}

try { $null = $form.ShowDialog() }
finally { $timer.Dispose(); $tooltip.Dispose(); $form.Dispose() }
