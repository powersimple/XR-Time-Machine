// XR Time Machine: install, repair, update and uninstall in a project. Nothing is ever deleted: whatever an uninstall
// takes away is moved to <project>/XRTM~/ (Unity ignores folders ending in ~).
using System;
using System.IO;
using System.Linq;
using UnityEditor;
using UnityEngine;

namespace XRTM.Editor
{
    public static class XrtmInstaller
    {
        // The project's settings. The same file goes into script.js as window.XRTM_CONFIG, so its shape is the runtime's
        // (Runtime~/js/00-head.js DEFAULTS); "anchor", "position", "rotation", "width" are for the editor (where the parts go).
        public const string DefaultProjectJson =
@"{
  ""xrtm"": 1,
  ""enabled"": true,
  ""world"": """",
  ""console"": { ""anchor"": """", ""position"": [0, 0, 0], ""rotation"": [0, 0, 0], ""scale"": 1 },
  ""palette"": { ""enabled"": true, ""bone"": ""LEFTARM_LOWER"" },
  ""diorama"": { ""anchor"": """", ""position"": [2, 0, 2], ""rotation"": [0, 0, 0], ""scale"": 0.06 },
  ""screen"": { ""anchor"": """", ""position"": [0, 4, 10], ""rotation"": [0, 0, 0], ""width"": 8 },
  ""media"": { ""items"": [] },
  ""worldKeys"": [],
  ""record"": { ""poseHz"": 20 }
}
";

        /// <summary>Install or repair: folders, project config, script blocks, hierarchy. Safe to run any number of times.</summary>
        public static bool InstallOrRepair(bool interactive)
        {
            try
            {
                EnsureFolders();
                EnsureProjectConfig();
                var ok = WriteScriptBlock(interactive);
                XrtmHierarchyHook.TryBuild();
                AssetDatabase.Refresh();
                XrtmLog.Info("install or repair done in " + XrtmPaths.ProjectRoot);
                return ok;
            }
            catch (Exception e)
            {
                XrtmLog.Error("install failed: " + e);
                if (interactive) EditorUtility.DisplayDialog("XR Time Machine", "Install failed:\n" + e.Message, "OK");
                return false;
            }
        }

        public static void EnsureFolders()
        {
            foreach (var d in new[] { XrtmPaths.AssetsRoot, XrtmPaths.ContentRoot, XrtmPaths.RecordingsRoot })
                Directory.CreateDirectory(XrtmPaths.Abs(d));
            var readme = XrtmPaths.Abs(XrtmPaths.AssetsRoot + "/README.md");
            if (!File.Exists(readme))
                File.WriteAllText(readme,
                    "# XR Time Machine content (this project)\n\n" +
                    "The same layout in every project:\n\n" +
                    "- `xrtm.project.json`: this world's settings (anchors, screens, media lists, shows). The menu writes it into script.js.\n" +
                    "- `Content/<Show>/`: bespoke content for one show (`show.json`, `media.json`, models, images).\n" +
                    "- `Recordings/`: imported `.xrtm` recordings.\n\n" +
                    "Menu: **XR Time Machine**. Uninstalling moves this folder to `XRTM~/`; nothing is deleted.\n");
        }

        public static void EnsureProjectConfig()
        {
            var p = XrtmPaths.Abs(XrtmPaths.ProjectConfig);
            if (File.Exists(p)) return;
            var text = DefaultProjectJson.Replace("\"world\": \"\"", "\"world\": \"" + Application.productName.Replace("\"", "") + "\"");
            File.WriteAllText(p, text.Replace("\r\n", "\n"));
            XrtmLog.Info("wrote " + XrtmPaths.ProjectConfig);
        }

        /// <summary>Writes the three blocks at the end of Assets/WebRoot/script.js, backing the file up first.</summary>
        public static bool WriteScriptBlock(bool interactive)
        {
            var script = XrtmPaths.Abs(XrtmPaths.WebRootScript);
            if (!File.Exists(script))
            {
                XrtmLog.Warn("no " + XrtmPaths.WebRootScript + " in this project (run Creator SDK > Setup first)");
                return false;
            }
            var dist = XrtmPaths.RuntimeDist;
            if (!File.Exists(dist))
            {
                XrtmLog.Error("the runtime isn't built: " + dist + " (run Runtime~/build.mjs in the package source)");
                if (interactive) EditorUtility.DisplayDialog("XR Time Machine", "The runtime isn't built yet:\n" + dist, "OK");
                return false;
            }
            var text = File.ReadAllText(script);
            var parts = XrtmScriptBlock.Parse(text);
            var json = File.ReadAllText(XrtmPaths.Abs(XrtmPaths.ProjectConfig)).Trim();
            var config = new[] { "window.XRTM_CONFIG = " + json.Replace("\r\n", "\n").Replace("\n", parts.Eol) + ";" };
            var hooks = XrtmScriptBlock.CarryOldConfig(parts);
            var runtime = XrtmScriptBlock.Lines(File.ReadAllText(dist));
            var next = XrtmScriptBlock.Compose(parts, XrtmScriptBlock.Lines(string.Join("\n", config)), hooks, runtime, XrtmPaths.Version);
            if (next == text) { XrtmLog.Info("script.js already current"); return true; }
            Backup(script, "script.js");
            File.WriteAllText(script, next);
            XrtmLog.Info("script.js: wrote the XR Time Machine " + XrtmPaths.Version + " blocks (" + runtime.Count + " runtime lines)");
            return true;
        }

        public static void SetEnabled(bool on)
        {
            var p = XrtmPaths.Abs(XrtmPaths.ProjectConfig);
            EnsureProjectConfig();
            var t = File.ReadAllText(p);
            // only the first "enabled" (top level) is the world switch; groups have their own
            var i = t.IndexOf("\"enabled\"", StringComparison.Ordinal);
            if (i < 0) { XrtmLog.Warn("no \"enabled\" in " + XrtmPaths.ProjectConfig); return; }
            var j = t.IndexOfAny(new[] { ',', '\n', '}' }, i);
            File.WriteAllText(p, t.Substring(0, i) + "\"enabled\": " + (on ? "true" : "false") + t.Substring(j));
            WriteScriptBlock(false);
            XrtmLog.Info("world switch: " + (on ? "on" : "off"));
        }

        /// <summary>Copies the package from its source folder into Packages/ (embedded), so the project carries it.</summary>
        public static bool UpdateFromSource(bool interactive)
        {
            var src = XrtmPaths.Source;
            var dst = XrtmPaths.InstalledPackage;
            if (!Directory.Exists(src))
            {
                XrtmLog.Error("source not found: " + src);
                if (interactive) EditorUtility.DisplayDialog("XR Time Machine", "The package source wasn't found:\n" + src, "OK");
                return false;
            }
            if (Path.GetFullPath(src).TrimEnd('\\', '/').Equals(Path.GetFullPath(dst).TrimEnd('\\', '/'), StringComparison.OrdinalIgnoreCase))
            {
                XrtmLog.Info("this project is the package source; nothing to copy");
                return true;
            }
            var n = CopyTree(src, dst);
            XrtmLog.Info("updated " + n + " files from " + src);
            AssetDatabase.Refresh();
            UnityEditor.PackageManager.Client.Resolve();
            return true;
        }

        static int CopyTree(string src, string dst)
        {
            var n = 0;
            foreach (var f in Directory.GetFiles(src, "*", SearchOption.AllDirectories))
            {
                var rel = f.Substring(src.Length).TrimStart('\\', '/');
                if (rel.Contains("node_modules") || rel.StartsWith(".git")) continue;
                var to = Path.Combine(dst, rel);
                Directory.CreateDirectory(Path.GetDirectoryName(to));
                if (File.Exists(to) && new FileInfo(to).Length == new FileInfo(f).Length && File.ReadAllBytes(to).SequenceEqual(File.ReadAllBytes(f))) continue;
                File.Copy(f, to, true);
                n++;
            }
            return n;
        }

        /// <summary>Uninstall: script blocks out, hierarchy out, package and (optionally) content moved to XRTM~/.</summary>
        public static void Uninstall(bool takeContent, bool removePackage, bool interactive)
        {
            var stamp = XrtmPaths.Stamp();
            var attic = Path.Combine(XrtmPaths.Attic, "uninstalled-" + stamp);
            Directory.CreateDirectory(attic);

            var script = XrtmPaths.Abs(XrtmPaths.WebRootScript);
            if (File.Exists(script))
            {
                File.Copy(script, Path.Combine(attic, "script.js"), true);
                File.WriteAllText(script, XrtmScriptBlock.Uninstall(File.ReadAllText(script)));
                XrtmLog.Info("script.js: XR Time Machine blocks removed (copy in " + attic + ")");
            }

            XrtmHierarchyHook.TryRemove(attic);

            if (takeContent && Directory.Exists(XrtmPaths.Abs(XrtmPaths.AssetsRoot)))
            {
                var to = Path.Combine(attic, "XRTM");
                MoveDir(XrtmPaths.Abs(XrtmPaths.AssetsRoot), to);
                var meta = XrtmPaths.Abs(XrtmPaths.AssetsRoot) + ".meta";
                if (File.Exists(meta)) File.Move(meta, to + ".meta");
                XrtmLog.Info("content moved to " + to);
            }

            AssetDatabase.Refresh();

            if (removePackage && Directory.Exists(XrtmPaths.InstalledPackage))
            {
                // last: this code lives in that package, so the domain reloads once it's gone
                MoveDir(XrtmPaths.InstalledPackage, Path.Combine(attic, XrtmPaths.PackageName));
                XrtmLog.Info("package moved to the attic; Unity will reload without it");
                UnityEditor.PackageManager.Client.Resolve();
            }
            if (interactive) EditorUtility.DisplayDialog("XR Time Machine", "Uninstalled. Everything removed was moved to:\n" + attic, "OK");
        }

        static void MoveDir(string from, string to)
        {
            Directory.CreateDirectory(Path.GetDirectoryName(to));
            if (Directory.Exists(to)) to += "-" + XrtmPaths.Stamp();
            Directory.Move(from, to);
        }

        public static void Backup(string file, string name)
        {
            var dir = Path.Combine(XrtmPaths.Attic, "backups");
            Directory.CreateDirectory(dir);
            File.Copy(file, Path.Combine(dir, XrtmPaths.Stamp() + "-" + name), true);
        }
    }
}
