// XR Time Machine: archive an event. Its objects are grouped under "=== EVENTS ===/<Event>" (or "XRTM Events/<Event>")
// and the group is switched off. Nothing is deleted; switching the group back on restores the event. Each archive is
// recorded in Assets/XRTM/archive.json so a world's builder (or Doctor) can re-apply it after a scene rebuild.
using System.Collections.Generic;
using System.IO;
using System.Linq;
using UnityEditor;
using UnityEditor.SceneManagement;
using UnityEngine;

namespace XRTM.Editor
{
    public static class XrtmArchive
    {
        public const string EventsRoot = "=== EVENTS ===";

        /// <summary>Groups the named objects (scene paths or names) under the event, switched off. Returns how many moved.</summary>
        public static int Archive(string eventName, IEnumerable<string> objects, bool active = false)
        {
            var scene = EditorSceneManager.GetActiveScene();
            var root = scene.GetRootGameObjects().FirstOrDefault(g => g.name == EventsRoot)
                       ?? scene.GetRootGameObjects().FirstOrDefault(g => g.name == "XRTM Events")
                       ?? new GameObject("XRTM Events");
            var group = root.transform.Find(eventName)?.gameObject;
            if (group == null)
            {
                group = new GameObject(eventName);
                Undo.RegisterCreatedObjectUndo(group, "Archive " + eventName);
                group.transform.SetParent(root.transform, false);
            }
            var moved = 0;
            foreach (var spec in objects)
            {
                var go = Find(scene, spec);
                if (go == null) { XrtmLog.Warn("archive " + eventName + ": no object " + spec); continue; }
                if (go.transform.IsChildOf(group.transform)) continue;
                Undo.SetTransformParent(go.transform, group.transform, true, "Archive " + eventName);
                moved++;
            }
            group.SetActive(active);
            EditorSceneManager.MarkSceneDirty(scene);
            Record(eventName, objects, active);
            XrtmLog.Info("archived " + moved + " object(s) under " + root.name + "/" + eventName + (active ? " (on)" : " (off)"));
            return moved;
        }

        public static GameObject Find(UnityEngine.SceneManagement.Scene scene, string spec)
        {
            var go = GameObject.Find(spec);
            if (go != null) return go;
            foreach (var r in scene.GetRootGameObjects())
            {
                if (r.name == spec) return r;
                var t = r.GetComponentsInChildren<Transform>(true).FirstOrDefault(x => x.name == spec || Path(x) == spec);
                if (t != null) return t.gameObject;
            }
            return null;
        }

        public static string Path(Transform t) => t.parent == null ? t.name : Path(t.parent) + "/" + t.name;

        static void Record(string eventName, IEnumerable<string> objects, bool active)
        {
            XrtmInstaller.EnsureFolders();
            var p = XrtmPaths.Abs(XrtmPaths.AssetsRoot + "/archive.json");
            var lines = File.Exists(p) ? File.ReadAllLines(p).Where(l => !l.Contains("\"event\": \"" + eventName + "\"")).ToList() : new List<string>();
            lines.RemoveAll(l => l.Trim() == "" || l.Trim() == "[" || l.Trim() == "]");
            for (var i = 0; i < lines.Count; i++) lines[i] = lines[i].TrimEnd(',');
            lines.Add("  { \"event\": \"" + eventName + "\", \"active\": " + (active ? "true" : "false") + ", \"objects\": [" +
                      string.Join(", ", objects.Select(o => "\"" + o.Replace("\"", "") + "\"")) + "] }");
            File.WriteAllText(p, "[\n" + string.Join(",\n", lines) + "\n]\n");
        }

        /// <summary>Puts every recorded archive back (after a world's builder has rebuilt the scene). Returns events applied.</summary>
        public static int Reapply()
        {
            var p = XrtmPaths.Abs(XrtmPaths.AssetsRoot + "/archive.json");
            if (!File.Exists(p)) return 0;
            var n = 0;
            foreach (var line in File.ReadAllLines(p))
            {
                var m = System.Text.RegularExpressions.Regex.Match(line, "\"event\": \"([^\"]+)\", \"active\": (true|false), \"objects\": \\[(.*)\\]");
                if (!m.Success) continue;
                var objs = System.Text.RegularExpressions.Regex.Matches(m.Groups[3].Value, "\"([^\"]+)\"").Cast<System.Text.RegularExpressions.Match>().Select(x => x.Groups[1].Value).ToList();
                Archive(m.Groups[1].Value, objs, m.Groups[2].Value == "true");
                n++;
            }
            return n;
        }

        public static void Dialog()
        {
            var sel = Selection.gameObjects;
            if (sel.Length == 0)
            {
                EditorUtility.DisplayDialog("Archive Event", "Select the event's objects in the Hierarchy first.", "OK");
                return;
            }
            var name = "Event " + System.DateTime.Now.Year;
            if (!EditorUtility.DisplayDialog("Archive Event", "Group the " + sel.Length + " selected object(s) under '" + EventsRoot + "/" + name +
                "' and switch the group off?\n\nRename the group afterwards. Nothing is deleted.", "Archive", "Cancel")) return;
            Archive(name, sel.Select(g => Path(g.transform)).ToList());
        }
    }
}
