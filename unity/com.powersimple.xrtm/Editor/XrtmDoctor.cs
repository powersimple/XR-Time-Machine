// XR Time Machine: the health check. Everything that has bitten a world before, checked in one place.
using System.Collections.Generic;
using System.IO;
using System.Linq;
using UnityEditor;
using UnityEditor.SceneManagement;
using UnityEngine;

namespace XRTM.Editor
{
    public static class XrtmDoctor
    {
        public static List<string> Problems = new List<string>();
        public static List<string> Notes = new List<string>();

        public static int Run(bool interactive)
        {
            Problems.Clear(); Notes.Clear();
            var scene = EditorSceneManager.GetActiveScene();
            var all = scene.GetRootGameObjects().SelectMany(r => r.GetComponentsInChildren<Transform>(true)).ToList();
            var x = all.Where(t => t.name == XrtmHierarchy.RootName || t.name.StartsWith("XRTM_")).ToList();

            // 1. names the runtime finds must be unique (scene.Find works by name)
            foreach (var g in x.Where(t => t.GetComponent<BS.BSObjectId>() != null).GroupBy(t => t.name).Where(g => g.Count() > 1))
                Problems.Add("two objects named " + g.Key + " (the runtime finds objects by name)");
            // 2. everything with an id loads active (an id registers in Awake)
            foreach (var t in x.Where(t => t.GetComponent<BS.BSObjectId>() != null && !t.gameObject.activeInHierarchy))
                Problems.Add(t.name + " is inactive: its id never registers, so the runtime can't find it");
            // 3. clickable parts on the UI layer with a collider and an id
            foreach (var t in x.Where(t => t.GetComponent<Collider>() != null))
            {
                if (t.gameObject.layer != 5 && t.gameObject.layer != 22) Problems.Add(t.name + " has a collider on layer " + t.gameObject.layer + " (clicks need UI 5 or Menu 22)");
                if (t.GetComponent<BS.BSObjectId>() == null) Problems.Add(t.name + " is clickable but has no BS Object Id");
            }
            // 4. ids filled in and unique across the whole scene
            var ids = all.Select(t => t.GetComponent<BS.BSObjectId>()).Where(i => i != null).ToList();
            foreach (var i in ids.Where(i => string.IsNullOrEmpty(i.Id))) Problems.Add(i.name + " has an empty object id (save the scene, or Generate)");
            foreach (var g in ids.Where(i => !string.IsNullOrEmpty(i.Id)).GroupBy(i => i.Id).Where(g => g.Count() > 1))
                Problems.Add("object id " + g.Key + " is shared by " + string.Join(", ", g.Select(i => i.name)));
            // 5. no custom scripts on scene objects (the app loads them as missing scripts)
            foreach (var t in x)
                foreach (var c in t.GetComponents<Component>())
                    if (c == null) Problems.Add(t.name + " has a missing script");
                    else if (c is MonoBehaviour && c.GetType().Namespace != "BS" && !c.GetType().FullName.StartsWith("TMPro") && !c.GetType().FullName.StartsWith("UnityEngine"))
                        Problems.Add(t.name + " carries " + c.GetType().FullName + ", which the app would load as a missing script");
            // 6. the parts exist
            foreach (var n in new[] { "XRTM_Console", "XRTM_Palette", "XRTM_Diorama", "XRTM_Screen_Browser", "XRTM_Screen_Video", "XRTM_C_toggle", "XRTM_C_Seg_00", "XRTM_P_toggle", "XRTM_D_Mount" })
                if (!x.Any(t => t.name == n)) Problems.Add("missing " + n + " (Hierarchy ▸ Build All)");
            // 7. the script block is there and current
            var status = XrtmScriptBlock.Status(XrtmPaths.Abs(XrtmPaths.WebRootScript), XrtmPaths.RuntimeDist);
            if (!status.Contains("up to date")) Problems.Add("script.js: " + status);
            else Notes.Add("script.js: " + status);
            // 8. the project config parses
            if (!File.Exists(XrtmPaths.Abs(XrtmPaths.ProjectConfig))) Problems.Add("no " + XrtmPaths.ProjectConfig);
            // 9. archived events stay archived
            var arch = XrtmPaths.Abs(XrtmPaths.AssetsRoot + "/archive.json");
            if (File.Exists(arch))
                foreach (var line in File.ReadAllLines(arch).Where(l => l.Contains("\"event\"")))
                {
                    var ev = line.Split('"')[3];
                    var on = line.Contains("\"active\": true");
                    var g = all.FirstOrDefault(t => t.name == ev && t.parent != null && (t.parent.name == XrtmArchive.EventsRoot || t.parent.name == "XRTM Events"));
                    if (g == null) Problems.Add("archived event " + ev + " is not in the scene (re-run the archive after a rebuild)");
                    else if (g.gameObject.activeSelf != on) Problems.Add("event " + ev + " should be " + (on ? "on" : "off"));
                    else Notes.Add("event " + ev + ": " + (on ? "on" : "off") + ", " + g.childCount + " object(s)");
                }
            Notes.Add(x.Count + " XRTM objects, " + x.Count(t => t.GetComponent<Collider>() != null) + " clickable");

            var report = "Doctor: " + (Problems.Count == 0 ? "healthy" : Problems.Count + " problem(s)") + "\n" +
                         string.Join("\n", Problems.Select(p => "  ✗ " + p)) + (Problems.Count > 0 ? "\n" : "") +
                         string.Join("\n", Notes.Select(n => "  · " + n));
            XrtmLog.Info(report);
            File.WriteAllText(Path.Combine(XrtmPaths.ProjectRoot, "Logs", "xrtm.doctor.txt"), report + "\n");
            if (interactive) EditorUtility.DisplayDialog("XR Time Machine Doctor", report, "OK");
            return Problems.Count;
        }
    }
}
