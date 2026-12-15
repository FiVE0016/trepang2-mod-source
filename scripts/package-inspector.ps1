# Run from a source checkout with the .NET 10 SDK. The published tool
# needs only the Windows x64 .NET 10 runtime and the files in the output.
[CmdletBinding()]
param(
    [string]$OutputDirectory
)
$ErrorActionPreference = 'Stop'
if (-not $OutputDirectory) {
    $OutputDirectory = Join-Path $PSScriptRoot '..\outputs\inspector'
}
$project = Join-Path $PSScriptRoot '..\tools\inspect'
$notices = Join-Path $PSScriptRoot 'inspector-licenses'
$destination = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($OutputDirectory)
if (Test-Path -LiteralPath $destination) {
    throw "Output directory already exists. Supply a new -OutputDirectory. $destination"
}

# This is a positive list for the editor's metadata, bytecode, class, and PAK
# checks. Some types are inspected through reflection by CUE4Parse. If an
# assembly changes, review its notices and test a clean build before updating.
$expected = [ordered]@{
    'CUE4Parse.dll' = '7eac7e70eac22d91f2597f7823127c7d413f903a404527f6c18bcd930dd2755c'
    'FixedMathSharp.dll' = '3c0240d67a3daef47ca007b7920a81edb40ac97f01f64cc5e96b45e4e8ba7fee'
    'Fmod5Sharp.dll' = '5fd28433bee00c92c73763ee2ea310142197dabd86f762639e9ac04ed58168ac'
    'MemoryPack.Core.dll' = '6dc7785eea92dc72b9ea4d9d9b08c585ce87c11ec6b8388d00a179af694cf6be'
    'NAudio.Core.dll' = 'fcf493fc47a2f478a65303886b975fbdbf714cbb1f2d79f7fce97e4bb16b01a8'
    'Newtonsoft.Json.dll' = 'a28c251dfe36d881e9e2462e171441b8b0ec156fe3f452602c9149b1b9efe05b'
    'OffiUtils.dll' = '2b45e1e594855cefbc707f9f4517a09263b6cb17b1062012c56d1666750e3f22'
    'Serilog.dll' = 'e6b551a75ff7fff20dd0024670d5c42dfb74afa16d54aa0201106dea400a9505'
    'SevenZip.dll' = '976dcd9850b04cae4c4980dd47d58758535f00df6b5ab5cb4fb416eb2c93b788'
    'UE4Config.dll' = '79ef7a5b840cb0b337fe195746c08121dbc5e0c7862596ad44ad3d46137475ce'
    'ZstdSharp.dll' = 'b285bb9f59928becb8e048bf2a75e872f6555f8773d7b72386a9f77f447f425c'
}
$parent = Split-Path -Parent $destination
[System.IO.Directory]::CreateDirectory($parent) | Out-Null
$parent = (Resolve-Path -LiteralPath $parent).ProviderPath
$unique = '.inspect-' + [Guid]::NewGuid().ToString('N')
$temp = Join-Path $parent $unique
New-Item -ItemType Directory -Path $temp | Out-Null
try {
    $raw = Join-Path $temp 'publish'
    $bundle = Join-Path $temp 'bundle'
    foreach ($name in 'Inspect.csproj', 'Program.cs') {
        Copy-Item -LiteralPath (Join-Path $project $name) -Destination $temp
    }
    $source = Join-Path $temp 'Inspect.csproj'
    dotnet publish $source --configuration Release --runtime win-x64 --self-contained false -p:UseAppHost=false -p:DebugType=None -p:DebugSymbols=false -p:ContinuousIntegrationBuild=true --output $raw
    if ($LASTEXITCODE -ne 0) { throw 'Inspect publish failed.' }
    $notice = Join-Path $notices 'THIRD-PARTY-NOTICES.txt'
    $index = Get-Content -LiteralPath $notice -Encoding UTF8 -Raw
    foreach ($name in $expected.Keys) {
        $hash = (Get-FileHash -Algorithm SHA256 -LiteralPath (Join-Path $raw $name)).Hash
        if ($hash -ne $expected[$name] -or !$index.Contains($name)) {
            throw "Unreviewed dependency. Check SHA-256 and license before packaging $name"
        }
    }
    # Without a .deps.json the framework host resolves the selected assemblies
    # directly beside Inspect.dll. No separate probing path or NuGet cache.
    New-Item -ItemType Directory -Path $bundle | Out-Null
    foreach ($name in @('Inspect.dll', 'Inspect.runtimeconfig.json') + @($expected.Keys)) {
        Copy-Item -LiteralPath (Join-Path $raw $name) -Destination $bundle
    }
    Copy-Item -LiteralPath $notice -Destination $bundle
    Copy-Item -LiteralPath (Join-Path $notices 'licenses') -Destination $bundle -Recurse
    foreach ($match in [regex]::Matches($index, '(?m)^  (licenses/\S+)')) {
        $name = $match.Groups[1].Value
        if (!(Test-Path -LiteralPath (Join-Path $bundle $name) -PathType Leaf)) {
            throw "Missing third-party notice $name"
        }
    }
    [System.IO.Directory]::Move($bundle, $destination)
    Write-Output "Inspect package ready. $destination"
} finally {
    # The only disposable tree is this invocation's unique scratch directory.
    $actual = (Resolve-Path -LiteralPath $temp).ProviderPath
    if ((Split-Path -Parent $actual) -eq $parent -and (Split-Path -Leaf $actual) -eq $unique) {
        Remove-Item -LiteralPath $actual -Recurse -Force
    }
}
