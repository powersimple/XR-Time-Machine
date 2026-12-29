// XR Time Machine: the world-script blocks in Assets/WebRoot/script.js.
// Same markers as the 0.x installer (install.mjs), so 1.0 replaces an old block cleanly and uninstall restores the
// world's own lines byte for byte. Three blocks, in this order at the end of the file:
//   // >>> XR Time Machine config   (generated from Assets/XRTM/xrtm.project.json; do not edit)
//   // >>> XR Time Machine hooks    (yours: world-specific functions; install keeps it)
//   // >>> XR Time Machine recorder (the runtime, built from the package)
using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text;

namespace XRTM.Editor
{
    public static class XrtmScriptBlock
    {
        public const string ConfigBegin = "// >>> XR Time Machine config";
        public const string HooksBegin = "// >>> XR Time Machine hooks";
        public const string Begin = "// >>> XR Time Machine recorder";
        public const string ConfigEnd = "// <<< XR Time Machine config";
        public const string HooksEnd = "// <<< XR Time Machine hooks";
        public const string End = "// <<< XR Time Machine recorder";

        public class Parts
        {
            public List<string> Own = new List<string>();
            public List<string> Config;
            public List<string> Hooks;
            public List<string> Plugin;
            public string PluginHeader;
            public string Eol = "\n";
        }

        public static List<string> Lines(string text)
        {
            var t = text.Replace("\r\n", "\n");
            if (t.EndsWith("\n")) t = t.Substring(0, t.Length - 1);
            return t.Split('\n').ToList();
        }

        public static Parts Parse(string text)
        {
            var p = new Parts { Eol = text.Contains("\r\n") ? "\r\n" : "\n" };
            List<string> cur = null;
            foreach (var l in Lines(text))
            {
                if (l.StartsWith(ConfigBegin)) { cur = p.Config = new List<string>(); continue; }
                if (l.StartsWith(HooksBegin)) { cur = p.Hooks = new List<string>(); continue; }
                if (l.StartsWith(Begin)) { cur = p.Plugin = new List<string>(); p.PluginHeader = l; continue; }
                if (cur != null && (l == ConfigEnd || l == HooksEnd || l == End)) { cur = null; continue; }
                (cur ?? p.Own).Add(l);
            }
            while (p.Own.Count > 0 && p.Own[p.Own.Count - 1].Trim() == "") p.Own.RemoveAt(p.Own.Count - 1);
            return p;
        }

        public static string Compose(Parts p, IList<string> config, IList<string> hooks, IList<string> runtime, string version)
        {
            var o = new List<string>(p.Own) { "" };
            o.Add(ConfigBegin + " (generated from Assets/XRTM/xrtm.project.json by the XR Time Machine menu; edit that file, not this block)");
            o.AddRange(config);
            o.Add(ConfigEnd);
            o.Add("");
            o.Add(HooksBegin + " (yours: world-specific functions the runtime calls; install keeps this block)");
            o.AddRange(hooks);
            o.Add(HooksEnd);
            o.Add("");
            o.Add(Begin + " v" + version + " (built from the com.powersimple.xrtm package; edit the package, not this block)");
            o.AddRange(runtime);
            o.Add(End);
            return string.Join(p.Eol, o) + p.Eol;
        }

        public static string Uninstall(string text)
        {
            var p = Parse(text);
            return string.Join(p.Eol, p.Own) + p.Eol;
        }

        public static readonly string[] DefaultHooks =
        {
            "window.XRTM_HOOKS = window.XRTM_HOOKS || {",
            "    // keys: { \"My Key\": () => { ... } },   // world keys shown on the console's WORLD page",
            "    // onCue: (cue) => { },                    // a show cue changed",
            "    // onLayer: (layer) => { },                // a layer started, stopped or moved",
            "};",
        };

        /// <summary>Old 0.x config blocks become a comment in the hooks block, so nothing is lost.</summary>
        public static List<string> CarryOldConfig(Parts p)
        {
            var hooks = p.Hooks != null ? new List<string>(p.Hooks) : new List<string>(DefaultHooks);
            if (p.Config != null && p.Config.Any(l => l.Contains("XRTM_CONFIG")) && !p.Config.Any(l => l.Contains("\"xrtm\": 1") || l.Contains("\"xrtm\":1")))
            {
                hooks.Add("/* The 0.x config this world had before XR Time Machine 1.0 (kept for reference; not used):");
                foreach (var l in p.Config) hooks.Add(l.Replace("*/", "* /"));
                hooks.Add("*/");
            }
            return hooks;
        }

        public static string Status(string scriptPath, string distPath)
        {
            if (!File.Exists(scriptPath)) return "no script.js at " + scriptPath;
            var p = Parse(File.ReadAllText(scriptPath));
            if (p.Plugin == null) return "not installed";
            var current = File.Exists(distPath) && string.Join("\n", p.Plugin) == string.Join("\n", Lines(File.ReadAllText(distPath)));
            return (p.PluginHeader ?? "installed") + (current ? " — up to date" : " — OUT OF DATE (Script ▸ Write Script Block)");
        }
    }
}
