// XR Time Machine: review renders of the controls (Logs/xrtm-shots/*.png), for judging the looks without a headset.
// A temporary camera and key light are made, used and destroyed; nothing in the scene is changed.
using System.IO;
using UnityEditor;
using UnityEditor.SceneManagement;
using UnityEngine;

namespace XRTM.Editor
{
    public static class XrtmShots
    {
        public static void Run()
        {
            var dir = Path.Combine(XrtmPaths.ProjectRoot, "Logs", "xrtm-shots");
            Directory.CreateDirectory(dir);
            var n = 0;
            n += Shot("XRTM_Console", dir, "console_operator", new Vector3(0, 0.38f, -0.36f), 0.62f);
            n += Shot("XRTM_Console", dir, "console_close", new Vector3(-0.12f, 0.16f, -0.12f), 0.22f, new Vector3(-0.15f, 0, 0.06f));
            n += Shot("XRTM_Palette", dir, "palette", new Vector3(0, 0.16f, -0.16f), 0.19f);
            n += Shot("XRTM_Diorama", dir, "diorama", new Vector3(0, 2.6f, -2.2f), 3.2f, new Vector3(0, 0.6f, 0));
            n += WideShot(dir);
            XrtmLog.Info("review shots: " + n + " in " + dir);
        }

        static int Shot(string target, string dir, string name, Vector3 offset, float frame, Vector3 lookOffset = default)
        {
            var t = XrtmHierarchy.Named(target);
            if (t == null) { XrtmLog.Warn("shot " + name + ": no " + target); return 0; }
            var tr = t.transform;
            var look = tr.TransformPoint(lookOffset);
            var from = tr.TransformPoint(offset);
            return Render(dir, name, from, look, tr.up, frame, true);
        }

        static int WideShot(string dir)
        {
            var c = XrtmHierarchy.Named("XRTM_Console");
            if (c == null) return 0;
            var tr = c.transform;
            return Render(dir, "console_in_world", tr.TransformPoint(new Vector3(0, 1.2f, -1.8f)), tr.position, Vector3.up, 2.4f, false);
        }

        static int Render(string dir, string name, Vector3 from, Vector3 look, Vector3 up, float frame, bool keyLight)
        {
            const int W = 1600, H = 1000;
            var camGo = new GameObject("XRTM_ShotCamera") { hideFlags = HideFlags.HideAndDontSave };
            var lightGo = new GameObject("XRTM_ShotLight") { hideFlags = HideFlags.HideAndDontSave };
            var rt = new RenderTexture(W, H, 24, RenderTextureFormat.ARGB32) { antiAliasing = 8 };
            try
            {
                var cam = camGo.AddComponent<Camera>();
                cam.transform.position = from;
                cam.transform.rotation = Quaternion.LookRotation(look - from, up);
                var dist = Vector3.Distance(from, look);
                cam.fieldOfView = Mathf.Clamp(2f * Mathf.Atan(frame * 0.5f / dist) * Mathf.Rad2Deg, 8f, 90f);
                cam.nearClipPlane = 0.005f; cam.farClipPlane = 500f;
                cam.clearFlags = CameraClearFlags.SolidColor;
                cam.backgroundColor = new Color(0.02f, 0.02f, 0.025f);
                cam.targetTexture = rt;
                if (keyLight)
                {
                    var l = lightGo.AddComponent<Light>();
                    l.type = LightType.Directional; l.intensity = 1.1f; l.color = new Color(1f, 0.93f, 0.82f);
                    l.transform.rotation = Quaternion.LookRotation((look - from).normalized + Vector3.down * 1.2f + Vector3.right * 0.4f);
                }
                cam.Render();
                RenderTexture.active = rt;
                var tex = new Texture2D(W, H, TextureFormat.RGB24, false);
                tex.ReadPixels(new Rect(0, 0, W, H), 0, 0);
                tex.Apply();
                File.WriteAllBytes(Path.Combine(dir, name + ".png"), tex.EncodeToPNG());
                Object.DestroyImmediate(tex);
                return 1;
            }
            finally
            {
                RenderTexture.active = null;
                Object.DestroyImmediate(camGo);
                Object.DestroyImmediate(lightGo);
                rt.Release();
                Object.DestroyImmediate(rt);
            }
        }
    }

    /// <summary>Unattended entry points (e.g. Sphererebro's "exec XRTM.Editor.XrtmAutomation.SelfTest").</summary>
    public static class XrtmAutomation
    {
        public static void Install() => XrtmInstaller.InstallOrRepair(false);
        public static void UpdateFromSource() => XrtmInstaller.UpdateFromSource(false);
        public static void BuildAll() => XrtmHierarchy.BuildAll(false);
        public static void Doctor() => XrtmDoctor.Run(false);
        public static void Export() => XrtmHierarchy.Export();
        public static void Shots() => XrtmShots.Run();
        public static void WriteScript() => XrtmInstaller.WriteScriptBlock(false);

        /// <summary>Called by a world's builder after it rebuilds the scene (Sphererebro: SphererebroBuilder, by reflection).</summary>
        public static void AfterWorldBuild()
        {
            XrtmHierarchy.BuildAll(false);
            XrtmArchive.Reapply();
        }

        /// <summary>Sphererebro, Ben 2026-12-17: "remove the ImmersiveX branding, hide it in Sphererebro under an event
        /// ImmersiveX 2026. That whole show can get archived in the dome, and shut off." The IPN branding stays.</summary>
        public static void ArchiveImmersiveX2026()
        {
            XrtmArchive.Archive("ImmersiveX 2026", new[] { "=== SHOW ===/IX_Logo", "=== SHOW ===/Talk", "=== VISTA ===/Presenter_Browser", "=== VISTA ===/Presenter_Mirror" }, false);
        }

        public static void SaveScene()
        {
            var s = EditorSceneManager.GetActiveScene();
            EditorSceneManager.SaveScene(s);
            AssetDatabase.SaveAssets();
            XrtmLog.Info("saved " + s.path);
        }

        /// <summary>Install or repair, build the hierarchy, health check, export for the simulator, review shots.</summary>
        public static void SelfTest()
        {
            XrtmInstaller.InstallOrRepair(false);
            var problems = XrtmDoctor.Run(false);
            XrtmHierarchy.Export();
            XrtmShots.Run();
            XrtmLog.Info("self test done: " + (problems == 0 ? "healthy" : problems + " problem(s)"));
        }
    }
}
