using System.Collections;
using System.Reflection;
using System.Text.Json;
using System.Text.RegularExpressions;
using CUE4Parse.UE4.Assets;
using CUE4Parse.UE4.Assets.Readers;
using CUE4Parse.UE4.Kismet;
using CUE4Parse.UE4.Objects.UObject;
using CUE4Parse.UE4.Pak;
using CUE4Parse.UE4.Readers;
using CUE4Parse.UE4.Versions;

var input = args[0];
if (input == "--meta-batch")
{
    foreach (var file in File.ReadLines(args[1]))
    {
        var head = File.ReadAllBytes(file + ".uasset");
        var exportBytes = File.ReadAllBytes(file + ".uexp");
        var ver = new VersionContainer(EGame.GAME_UE4_27);
        using var hr = new FByteArchive(file + ".uasset", head, ver);
        using var br = new FByteArchive(file + ".uexp", exportBytes, ver);
        var asset = new Package(hr, br, (FArchive?)null, null, null, true);
        Console.WriteLine(JsonSerializer.Serialize(new { File = file, Meta = ReadMeta(asset, head.Length) }));
    }
    return;
}
if (args.Length > 1 && args[1] == "--verify-pak")
{
    using var archive = new PakFileReader(input, new VersionContainer(EGame.GAME_UE4_27));
    archive.Mount(StringComparer.OrdinalIgnoreCase);
    var expectedCount = args.Length > 3 ? int.Parse(args[3]) : 78;
    if (archive.Files.Count != expectedCount) throw new InvalidDataException("Unexpected PAK entry count");
    foreach (var (name, file) in archive.Files)
    {
        var expectedPath = Path.Combine(args[2], name);
        if (!File.Exists(expectedPath)) expectedPath = Path.Combine(args[2], Path.GetFileName(name));
        var expected = File.ReadAllBytes(expectedPath);
        if (!file.Read(null).AsSpan().SequenceEqual(expected))
            throw new InvalidDataException($"PAK entry differs: {name}");
    }
    Console.WriteLine($"Independent reader mounted {archive.Files.Count} files. All payloads matched.");
    return;
}
var pattern = args.Length > 1 ? new Regex(args[1], RegexOptions.IgnoreCase) : null;
var properties = args.Contains("--properties");
var raw = args.Contains("--raw");
var data = File.ReadAllBytes(input + ".uasset");
var body = File.ReadAllBytes(input + ".uexp");
var versions = new VersionContainer(EGame.GAME_UE4_27);
using var headerReader = new FByteArchive(input + ".uasset", data, versions);
using var exportReader = new FByteArchive(input + ".uexp", body, versions);
var package = new Package(headerReader, exportReader, (FArchive?)null, null, null, true);
if (args.Contains("--meta"))
{
    Console.WriteLine(JsonSerializer.Serialize(ReadMeta(package, data.Length)));
    return;
}

static object ReadMeta(Package package, int headerLength)
{
    var defaults = package.ExportMap.Select((entry, i) => (entry, i))
        .Where(pair => pair.entry.ObjectName.Text.StartsWith("Default__", StringComparison.Ordinal))
        .Select(pair =>
        {
            var obj = package.ExportsLazy[pair.i].Value;
            var unlock = obj.Properties.FirstOrDefault(p => p.Name.Text == "UnlockReq");
            var cheats = obj.Properties.FirstOrDefault(p => p.Name.Text == "AllCheats")?.Tag?.GenericValue;
            var cheatArray = cheats?.GetType().GetField("Properties")?.GetValue(cheats) as IEnumerable;
            var cheatImports = cheatArray?.Cast<object>().Select(x =>
            {
                var reference = (FPackageIndex?)x.GetType().GetProperty("GenericValue")?.GetValue(x);
                if (reference is null || reference.Index >= 0) return $"unexpected {x}";
                return package.ImportMap[-reference.Index - 1].ObjectName.Text;
            }).ToArray();
            return new
            {
                Name = pair.entry.ObjectName.Text,
                Offset = pair.entry.SerialOffset - headerLength,
                Size = pair.entry.SerialSize,
                Unlock = (unlock?.Tag?.GenericValue as FPackageIndex)?.Index,
                UnlockType = unlock?.PropertyType.Text,
                CheatImports = cheatImports,
            };
        }).ToArray();
    return new
    {
        Names = package.NameMap.Select(n => n.Name),
        Defaults = defaults,
        Imports = package.ImportMap.Select(n => n.ObjectName.Text),
        ExportTable = package.Summary.ExportOffset,
        ExportCount = package.ExportMap.Length,
        BulkStart = package.Summary.BulkDataStartOffset,
    };
}
Console.WriteLine($"File={Path.GetFileName(input)} ExportTable={package.Summary.ExportOffset} " +
    $"ExportCount={package.ExportMap.Length} HeaderSize={package.Summary.TotalHeaderSize} BulkOffset={package.Summary.BulkDataStartOffset} " +
    $"Flags={package.Summary.PackageFlags}");

for (var i = 0; i < package.ExportMap.Length; i++)
{
    var export = package.ExportMap[i];
    var name = export.ObjectName.Text;
    var cls = export.ClassIndex.Name;
    if (pattern is not null && !pattern.IsMatch(name)) continue;
    var start = checked((int)export.SerialOffset - data.Length);
    var length = checked((int)export.SerialSize);
    Console.WriteLine($"{i+1} {cls} {name} body={start:X}+{length:X}");
    if (properties)
    {
        var obj = package.ExportsLazy[i].Value;
        foreach (var prop in obj.Properties)
            Console.WriteLine($"  {prop.Name}: {prop.Tag?.GenericValue} ({prop.PropertyType})");
        if (raw) Console.WriteLine("  " + Convert.ToHexString(body.AsSpan(start, length)));
    }
    if (args.Contains("--fields") && package.ExportsLazy[i].Value is UStruct structure)
    {
        foreach (var field in structure.ChildProperties)
        {
            var fields = field.GetType().GetFields(BindingFlags.Instance | BindingFlags.Public);
            var values = fields.Where(field => field.Name.Contains("Flags") || field.Name == "Name")
                .Select(f => $"{f.Name}={f.GetValue(field)}");
            Console.WriteLine("  field " + string.Join(" ", values));
        }
    }
    if (pattern is null || cls != "Function") continue;
    var code = FindScript(package, versions, name, body, start, length);
    if (code is null)
    {
        Console.WriteLine("  No nonempty script found");
        if (raw) Console.WriteLine("  " + Convert.ToHexString(body.AsSpan(start, length)));
        continue;
    }
    Console.WriteLine($"  Script body={code.Value.Start:X} storage={code.Value.Storage:X} memory={code.Value.Memory:X} flags={code.Value.Flags:X}");
    foreach (var statement in code.Value.Statements)
    {
        var hex = raw ? " " + Convert.ToHexString(body.AsSpan(code.Value.Start + statement.Storage, statement.Length)) : "";
        Console.WriteLine($"  {statement.Node.StatementIndex:X4} file={code.Value.Start+statement.Storage:X5} len={statement.Length:X3} {Show(statement.Node)}{hex}");
    }
}

static (int Start, int Storage, int Memory, uint Flags, List<(KismetExpression Node,int Storage,int Length)> Statements)?
    FindScript(Package package, VersionContainer versions, string name, byte[] body, int start, int length)
{
    var end = start + length;
    for (var trailer = 12; trailer <= 14; trailer += 2)
    {
        var scriptEnd = end - trailer;
        if (scriptEnd <= start + 8 || body[scriptEnd - 1] != (byte)EExprToken.EX_EndOfScript) continue;
        var flags = BitConverter.ToUInt32(body, scriptEnd);
        if (((flags & 0x40) != 0) != (trailer == 14)) continue;
        for (var pos = start; pos < scriptEnd - 8; pos++)
        {
            var storage = BitConverter.ToInt32(body, pos + 4);
            if (storage != scriptEnd - pos - 8) continue;
            var memory = BitConverter.ToInt32(body, pos);
            if (memory <= 0) continue;
            var source = body.AsSpan(pos + 8, storage).ToArray();
            using var script = new FKismetArchive(name, source, package, versions);
            var nodes = new List<(KismetExpression Node,int Storage,int Length)>();
            try
            {
                while (script.Position < script.Length)
                {
                    var storageIndex = (int)script.Position;
                    var node = script.ReadExpression();
                    nodes.Add((node, storageIndex, (int)script.Position - storageIndex));
                }
            }
            catch (Exception ex)
            {
                Console.Error.WriteLine($"Candidate {name} at {pos:X}: {ex.Message}");
                continue;
            }
            if (script.Position == storage && script.Index == memory &&
                nodes.Count > 0 && nodes[^1].Node.Token == EExprToken.EX_EndOfScript)
                return (pos + 8, storage, memory, flags, nodes);
            Console.Error.WriteLine($"Candidate {name} at {pos:X}: memory {script.Index:X} expected {memory:X}");
        }
    }
    return null;
}

static string Show(object? value, int depth = 0)
{
    if (value is null) return "null";
    if (depth > 12) return "...";
    if (value is FName name) return name.Text;
    if (value is FPackageIndex index) return $"{index.Name}#{index.Index}";
    if (value is FKismetPropertyPointer ptr)
        return ptr.bNew ? Show(ptr.New, depth + 1) : Show(ptr.Old, depth + 1);
    if (value is FFieldPath path)
        return $"[{string.Join(".", path.Path.Select(x => x.Text))}@{Show(path.ResolvedOwner, depth + 1)}]";
    if (value is string text) return "\"" + text.Replace("\r", " ").Replace("\n", " ") + "\"";
    if (value.GetType().IsPrimitive || value.GetType().IsEnum) return value.ToString() ?? "";
    if (value is IEnumerable seq) return "[" + string.Join(", ", seq.Cast<object?>().Select(x => Show(x, depth + 1))) + "]";
    if (value is KismetExpression || value is FKismetSwitchCase)
    {
        var label = value is KismetExpression node ? node.Token.ToString().Replace("EX_", "") : "Case";
        var fields = value.GetType().GetFields(BindingFlags.Instance | BindingFlags.Public)
            .Where(field => field.Name != "StatementIndex").Select(field => $"{field.Name}={Show(field.GetValue(value), depth + 1)}");
        var detail = string.Join(", ", fields);
        return detail.Length == 0 ? label : $"{label}({detail})";
    }
    return value.ToString() ?? "";
}
