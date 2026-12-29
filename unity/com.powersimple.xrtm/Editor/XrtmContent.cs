// XR Time Machine: bespoke content, stored the same way in every project:
//   Assets/XRTM/Content/<Show>/show.json   cues (what plays when: media, layers, world keys)
//   Assets/XRTM/Content/<Show>/media.json  the media list (video / youtube / page / fvp items)
using System;
using System.IO;
using System.Linq;
using System.Text.RegularExpressions;
using UnityEditor;
using UnityEngine;

namespace XRTM.Editor
{
    public static class XrtmContent
    {
        public static string Slug(string name) =>
            Regex.Replace(name.Trim(), "[^A-Za-z0-9]+", "-", RegexOptions.None, TimeSpan.FromSeconds(1)).Trim('-');

        public static string NewShow(string name)
        {
            XrtmInstaller.EnsureFolders();
            var slug = Slug(name);
            if (slug.Length == 0) throw new ArgumentException("a show needs a name");
            var dir = XrtmPaths.Abs(XrtmPaths.ContentRoot + "/" + slug);
            Directory.CreateDirectory(dir);
            var show = Path.Combine(dir, "show.json");
            if (!File.Exists(show))
                File.WriteAllText(show,
"{\n  \"xrtm\": 1,\n  \"kind\": \"show\",\n  \"title\": " + Json(name) + ",\n  \"cues\": [\n" +
"    { \"id\": \"1\", \"name\": \"Opening\", \"media\": null, \"layers\": [] }\n  ]\n}\n");
            var media = Path.Combine(dir, "media.json");
            if (!File.Exists(media))
                File.WriteAllText(media,
"{\n  \"xrtm\": 1,\n  \"kind\": \"media\",\n  \"items\": [\n" +
"    { \"id\": \"intro\", \"title\": \"Intro\", \"backend\": \"video\", \"url\": \"https://media.immersivepublic.network/\" }\n  ]\n}\n");
            AssetDatabase.Refresh();
            XrtmLog.Info("new show: " + XrtmPaths.ContentRoot + "/" + slug);
            return dir;
        }

        public static void NewShowDialog()
        {
            var name = "New Show " + DateTime.Now.ToString("yyyy-MM-dd");
            var dir = NewShow(name);
            EditorUtility.RevealInFinder(Path.Combine(dir, "show.json"));
        }

        static string Json(string s) => "\"" + s.Replace("\\", "\\\\").Replace("\"", "\\\"") + "\"";

        /// <summary>Checks every show and media file: parseable, an xrtm version, ids unique, backends known, urls https.</summary>
        public static int ValidateAll(bool interactive)
        {
            var root = XrtmPaths.Abs(XrtmPaths.ContentRoot);
            var problems = 0;
            if (!Directory.Exists(root)) { XrtmLog.Info("no content folder yet"); return 0; }
            var known = new[] { "video", "youtube", "page", "fvp" };
            foreach (var f in Directory.GetFiles(root, "*.json", SearchOption.AllDirectories))
            {
                var text = File.ReadAllText(f);
                var rel = f.Substring(XrtmPaths.ProjectRoot.Length + 1);
                if (!text.Contains("\"xrtm\"")) { XrtmLog.Warn(rel + ": no \"xrtm\" version"); problems++; }
                foreach (Match m in Regex.Matches(text, "\"backend\"\\s*:\\s*\"([^\"]*)\"", RegexOptions.None, TimeSpan.FromSeconds(1)))
                    if (!known.Contains(m.Groups[1].Value)) { XrtmLog.Warn(rel + ": unknown backend " + m.Groups[1].Value); problems++; }
                foreach (Match m in Regex.Matches(text, "\"url\"\\s*:\\s*\"([^\"]*)\"", RegexOptions.None, TimeSpan.FromSeconds(1)))
                    if (m.Groups[1].Value.StartsWith("http://")) { XrtmLog.Warn(rel + ": http url (the app wants https): " + m.Groups[1].Value); problems++; }
                var ids = Regex.Matches(text, "\"id\"\\s*:\\s*\"([^\"]*)\"", RegexOptions.None, TimeSpan.FromSeconds(1)).Cast<Match>().Select(m => m.Groups[1].Value).ToList();
                foreach (var d in ids.GroupBy(x => x).Where(g => g.Count() > 1)) { XrtmLog.Warn(rel + ": id used twice: " + d.Key); problems++; }
                try { JsonUtility.FromJson<Probe>(text); } catch (Exception e) { XrtmLog.Warn(rel + ": not valid JSON: " + e.Message); problems++; }
            }
            XrtmLog.Info("content check: " + (problems == 0 ? "all good" : problems + " problem(s), see the Console"));
            if (interactive) EditorUtility.DisplayDialog("XR Time Machine", problems == 0 ? "Content: all good." : problems + " problem(s): see the Console.", "OK");
            return problems;
        }

        [Serializable] class Probe { public int xrtm; }
    }
}
