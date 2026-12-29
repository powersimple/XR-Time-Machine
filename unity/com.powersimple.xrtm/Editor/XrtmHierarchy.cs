// XR Time Machine: the scene objects. One root "XRTM" (plus the console, which sits on the world's anchor so it
// moves with a rotating desk). Every object the runtime touches has a unique name starting "XRTM_", a BS Object Id,
// and loads ACTIVE (an id registers in Awake; the runtime hides things by scale, never SetActive). Clickable parts
// have a BoxCollider on the UI layer (5). Building is idempotent: Build All replaces the previous XRTM objects.
using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text;
using UnityEditor;
using UnityEditor.SceneManagement;
using UnityEngine;

namespace XRTM.Editor
{
    public static class XrtmHierarchyHook
    {
        public static void TryBuild()
        {
            try { XrtmHierarchy.BuildAll(false); } catch (Exception e) { XrtmLog.Warn("hierarchy not built: " + e.Message); }
        }
        public static void TryRemove(string attic)
        {
            try { XrtmHierarchy.Remove(attic); } catch (Exception e) { XrtmLog.Warn("hierarchy not removed: " + e.Message); }
        }
    }

    public static class XrtmHierarchy
    {
        public enum Part { Console, Palette, Diorama, Screen }
        public const string RootName = "XRTM";
        public const int UILayer = 5;

        // ---- key specs (metres; x right, z away from the person at the controls, y up)
        public class Key
        {
            public string Id; public bool Pill; public float W, D, X, Z; public Glyph Glyph; public string Text; public bool Red;
            public Key(string id, bool pill, float w, float d, float x, float z, Glyph g, string text = null, bool red = false)
            { Id = id; Pill = pill; W = w; D = d; X = x; Z = z; Glyph = g; Text = text; Red = red; }
        }

        const float KeyH = 0.007f, Chamfer = 0.0016f;

        // The console: transport, record, scrub rail, layers, media, people (exclusion), world keys, pages.
        public static List<Key> ConsoleKeys()
        {
            var k = new List<Key>();
            const float r = 0.034f;                                   // transport rounds, 34 mm
            float[] xs = { -0.255f, -0.212f, -0.163f, -0.114f, -0.065f, -0.022f };
            var t = new[] { ("toStart", Glyph.ToStart), ("back", Glyph.Back), ("toggle", Glyph.PlayPause), ("stop", Glyph.Stop), ("fwd", Glyph.Fwd), ("toEnd", Glyph.ToEnd) };
            for (var i = 0; i < t.Length; i++) k.Add(new Key(t[i].Item1, false, r, r, xs[i], 0.085f, t[i].Item2));
            k.Add(new Key("rec", false, 0.038f, 0.038f, 0.05f, 0.085f, Glyph.Rec, null, true));
            k.Add(new Key("mark", false, 0.03f, 0.03f, 0.098f, 0.085f, Glyph.Mark));
            k.Add(new Key("confirm", false, 0.03f, 0.03f, 0.14f, 0.085f, Glyph.Check));
            k.Add(new Key("cancel", false, 0.03f, 0.03f, 0.178f, 0.085f, Glyph.Cross));
            k.Add(new Key("palette", false, 0.026f, 0.026f, 0.212f, 0.085f, Glyph.Dot));   // the hand palette on / off
            k.Add(new Key("page", false, 0.03f, 0.03f, 0.245f, 0.085f, Glyph.Ring));
            // row 2: layers (select) and what to do with the selected one
            for (var i = 0; i < 4; i++) k.Add(new Key("layer" + (i + 1), true, 0.056f, 0.022f, -0.24f + i * 0.064f, -0.03f, Glyph.None, "L" + (i + 1)));
            k.Add(new Key("mute", true, 0.046f, 0.022f, 0.035f, -0.03f, Glyph.None, "MUTE"));
            k.Add(new Key("solo", true, 0.046f, 0.022f, 0.087f, -0.03f, Glyph.None, "SOLO"));
            k.Add(new Key("mini", true, 0.046f, 0.022f, 0.139f, -0.03f, Glyph.None, "MINI"));
            k.Add(new Key("drop", true, 0.046f, 0.022f, 0.191f, -0.03f, Glyph.None, "OUT"));
            k.Add(new Key("sync", true, 0.046f, 0.022f, 0.243f, -0.03f, Glyph.None, "LOCK"));
            // row 3: the item slots of the current page (media items, people, recordings or world keys) and paging
            k.Add(new Key("prev", false, 0.026f, 0.026f, -0.262f, -0.083f, Glyph.Left));
            for (var i = 0; i < 6; i++) k.Add(new Key("slot" + (i + 1), true, 0.068f, 0.024f, -0.205f + i * 0.076f, -0.083f, Glyph.None, "—"));
            k.Add(new Key("next", false, 0.026f, 0.026f, 0.262f, -0.083f, Glyph.Right));
            return k;
        }

        // The hand palette: a small console on the moderator's forearm.
        public static List<Key> PaletteKeys()
        {
            const float r = 0.022f;
            return new List<Key>
            {
                new Key("back", false, r, r, -0.054f, 0.028f, Glyph.Back),
                new Key("toggle", false, 0.026f, 0.026f, -0.026f, 0.028f, Glyph.PlayPause),
                new Key("fwd", false, r, r, 0.002f, 0.028f, Glyph.Fwd),
                new Key("stop", false, r, r, 0.028f, 0.028f, Glyph.Stop),
                new Key("rec", false, r, r, 0.056f, 0.028f, Glyph.Rec, null, true),
                new Key("layer", true, 0.034f, 0.016f, -0.046f, -0.032f, Glyph.None, "L1"),
                new Key("mini", true, 0.034f, 0.016f, -0.008f, -0.032f, Glyph.None, "MINI"),
                new Key("hide", false, 0.016f, 0.016f, 0.056f, -0.032f, Glyph.Minus),
            };
        }

        public const int ConsoleSegments = 48, PaletteSegments = 24;

        // ---------------------------------------------------------------- build

        public static void BuildAll(bool interactive)
        {
            var cfg = XrtmProjectConfig.Load();
            Build(Part.Console, false, cfg);
            Build(Part.Palette, false, cfg);
            Build(Part.Diorama, false, cfg);
            Build(Part.Screen, false, cfg);
            AssetDatabase.SaveAssets();
            Export();
            XrtmLog.Info("hierarchy built: console, palette, diorama, screen");
            if (interactive) EditorUtility.DisplayDialog("XR Time Machine", "Built the console, hand palette, diorama and screen.\nSave the scene to keep them.", "OK");
        }

        public static void Build(Part part, bool interactive) => Build(part, interactive, XrtmProjectConfig.Load());

        public static void Build(Part part, bool interactive, XrtmProjectConfig cfg)
        {
            var scene = EditorSceneManager.GetActiveScene();
            var root = Root(true);
            switch (part)
            {
                case Part.Console: BuildConsole(root, cfg); break;
                case Part.Palette: BuildPalette(root, cfg); break;
                case Part.Diorama: BuildDiorama(root, cfg); break;
                case Part.Screen: BuildScreen(root, cfg); break;
            }
            EditorSceneManager.MarkSceneDirty(scene);
            if (interactive) XrtmLog.Info("built " + part);
        }

        public static GameObject Root(bool create)
        {
            var scene = EditorSceneManager.GetActiveScene();
            var root = scene.GetRootGameObjects().FirstOrDefault(g => g.name == RootName);
            if (root == null && create)
            {
                root = new GameObject(RootName);
                Undo.RegisterCreatedObjectUndo(root, "XRTM root");
            }
            return root;
        }

        /// <summary>Finds a scene object anywhere (inactive too) by exact name.</summary>
        public static GameObject Named(string name)
        {
            if (string.IsNullOrEmpty(name)) return null;
            foreach (var r in EditorSceneManager.GetActiveScene().GetRootGameObjects())
            {
                if (r.name == name) return r;
                var t = r.GetComponentsInChildren<Transform>(true).FirstOrDefault(x => x.name == name);
                if (t != null) return t.gameObject;
            }
            return null;
        }

        static void Replace(string name)
        {
            var old = Named(name);
            if (old != null) Undo.DestroyObjectImmediate(old);
        }

        static GameObject Make(string name, Transform parent, Vector3 lp, Vector3 le, bool id = true)
        {
            var go = new GameObject(name);
            Undo.RegisterCreatedObjectUndo(go, "XRTM");
            go.transform.SetParent(parent, false);
            go.transform.localPosition = lp;
            go.transform.localEulerAngles = le;
            if (id) go.AddComponent<BS.BSObjectId>();
            return go;
        }

        static void Mesh(GameObject go, Mesh m, params Material[] mats)
        {
            go.AddComponent<MeshFilter>().sharedMesh = m;
            var r = go.AddComponent<MeshRenderer>();
            r.sharedMaterials = mats;
            r.shadowCastingMode = UnityEngine.Rendering.ShadowCastingMode.Off;   // Quest budget; keys are tiny
            r.receiveShadows = false;
            r.lightProbeUsage = UnityEngine.Rendering.LightProbeUsage.BlendProbes;
        }

        static void Collider(GameObject go, Vector3 size, Vector3 center)
        {
            go.layer = UILayer;
            var c = go.AddComponent<BoxCollider>();
            c.size = size; c.center = center; c.isTrigger = true;
        }

        /// <summary>One key: root (id, collider, the press moves it) + cap + legend + lit ring (id, hidden by scale).</summary>
        static GameObject BuildKey(Transform parent, string prefix, Key k, float scale = 1f)
        {
            var w = k.W * scale; var d = k.D * scale; var h = KeyH * scale;
            var key = Make(prefix + k.Id, parent, new Vector3(k.X * scale, 0, k.Z * scale), Vector3.zero);
            Collider(key, new Vector3(w + 0.006f * scale, h + 0.014f * scale, d + 0.006f * scale), new Vector3(0, h * 0.5f + 0.003f * scale, 0));
            var capId = (k.Pill ? "pill_" : "round_") + Mathf.RoundToInt(w * 10000) + "x" + Mathf.RoundToInt(d * 10000) + "_" + Mathf.RoundToInt(h * 10000);
            var cap = Make(prefix + k.Id + "_Cap", key.transform, Vector3.zero, Vector3.zero, false);
            Mesh(cap, XrtmKeys.KeyMesh(capId, w, d, h, Chamfer * scale), XrtmKeys.Mat("KeyCap"), XrtmKeys.Mat("Gold"));
            if (k.Glyph != Glyph.None)
            {
                var g = Make(prefix + k.Id + "_Legend", key.transform, new Vector3(0, h + 0.0003f, 0), Vector3.zero, false);
                Mesh(g, XrtmKeys.GlyphMesh(k.Glyph, Mathf.Min(w, d) * 0.5f), XrtmKeys.Mat(k.Red ? "Rec" : "Legend"));
            }
            if (k.Text != null)
                Label(key.transform, prefix + k.Id + "_Label", k.Text, new Vector3(0, h + 0.0004f, 0), w * 0.86f, d * 0.8f, d * 0.55f);
            var ring = Make(prefix + k.Id + "_Lit", key.transform, Vector3.zero, Vector3.zero);
            Mesh(ring, XrtmKeys.RingMesh(capId, w, d, 0.0012f * scale, 0.0036f * scale), XrtmKeys.Mat("Glow"));
            ring.transform.localScale = new Vector3(0.0001f, 0.0001f, 0.0001f);   // unlit until the runtime says so
            return key;
        }

        /// <summary>Small warm text lying on a surface (BS Text, read from the near side). Gold, never white.</summary>
        public static GameObject Label(Transform parent, string name, string text, Vector3 lp, float w, float d, float lineHeight)
        {
            var go = Make(name, parent, lp, new Vector3(90, 0, 0));
            const float s = 0.01f;                     // text units: 1 = 1 cm
            go.transform.localScale = Vector3.one * s;
            var t = go.AddComponent<BS.BSText>();
            var so = new SerializedObject(t);
            Prop(so, "text", p => p.stringValue = text);
            Prop(so, "color", p => p.vector4Value = new Vector4(XrtmKeys.Gold.r, XrtmKeys.Gold.g, XrtmKeys.Gold.b, 1));
            Prop(so, "fontSize", p => p.floatValue = lineHeight / s * 0.8f);
            Prop(so, "rectTransformSizeDelta", p => p.vector2Value = new Vector2(w / s, d / s));
            Prop(so, "enableWordWrapping", p => p.boolValue = false);
            so.ApplyModifiedPropertiesWithoutUndo();
            return go;
        }

        static void SetNum(SerializedObject so, string name, float v)
        {
            var p = so.FindProperty(name);
            if (p == null) { XrtmLog.Warn("no field " + name); return; }
            if (p.propertyType == SerializedPropertyType.Float) p.floatValue = v; else if (p.propertyType == SerializedPropertyType.Integer) p.intValue = (int)v;
        }

        static void Prop(SerializedObject so, string name, Action<SerializedProperty> set)
        {
            var p = so.FindProperty(name);
            if (p != null) set(p); else XrtmLog.Warn("BS Text has no field " + name);
        }

        static Transform Anchor(XrtmProjectConfig.Place place, GameObject root, out bool found)
        {
            var a = Named(place.anchor);
            found = a != null;
            if (!found && !string.IsNullOrEmpty(place.anchor)) XrtmLog.Warn("anchor not found: " + place.anchor + " (placing under XRTM)");
            return found ? a.transform : root.transform;
        }

        static GameObject Rail(Transform parent, string prefix, float x0, float x1, float z, int segments, float scale)
        {
            var len = x1 - x0;
            var rail = Make(prefix + "Rail", parent, new Vector3(x0, 0, z), Vector3.zero);
            var track = Make(prefix + "Rail_Track", rail.transform, Vector3.zero, Vector3.zero, false);
            Mesh(track, XrtmKeys.BarMesh("track_" + Mathf.RoundToInt(scale * 100), 0.003f * scale, 0.0015f * scale), XrtmKeys.Mat("GoldDim"));
            track.transform.localScale = new Vector3(len, 1, 1);
            var fill = Make(prefix + "Rail_Fill", rail.transform, new Vector3(0, 0.0004f, 0), Vector3.zero);
            Mesh(fill, XrtmKeys.BarMesh("fill_" + Mathf.RoundToInt(scale * 100), 0.0042f * scale, 0.0019f * scale), XrtmKeys.Mat("Gold"));
            fill.transform.localScale = new Vector3(0.0001f, 1, 1);
            var bead = Make(prefix + "Rail_Bead", rail.transform, new Vector3(0, 0.002f * scale, 0), Vector3.zero);
            Mesh(bead, XrtmKeys.KeyMesh("bead_" + Mathf.RoundToInt(scale * 100), 0.009f * scale, 0.009f * scale, 0.004f * scale, 0.0014f * scale), XrtmKeys.Mat("Gold"), XrtmKeys.Mat("Gold"));
            var segW = len / segments;
            for (var i = 0; i < segments; i++)
            {
                var s = Make(prefix + "Seg_" + i.ToString("00"), rail.transform, new Vector3((i + 0.5f) * segW, 0, 0), Vector3.zero);
                Collider(s, new Vector3(segW, 0.02f * scale, 0.022f * scale), new Vector3(0, 0.006f * scale, 0));
            }
            return rail;
        }

        static void BuildConsole(GameObject root, XrtmProjectConfig cfg)
        {
            Replace("XRTM_Console");
            var parent = Anchor(cfg.console, root, out _);
            var c = Make("XRTM_Console", parent, cfg.console.Pos, cfg.console.Euler);
            c.transform.localScale = Vector3.one * Mathf.Max(0.1f, cfg.console.scale);
            var plate = Make("XRTM_C_Plate", c.transform, new Vector3(0, -0.004f, 0), Vector3.zero, false);
            Mesh(plate, XrtmKeys.PlateMesh("console", 0.6f, 0.25f, 0.004f, 0.03f, 0.0012f), XrtmKeys.Mat("Plate"), XrtmKeys.Mat("GoldDim"));
            foreach (var k in ConsoleKeys()) BuildKey(c.transform, "XRTM_C_", k);
            Rail(c.transform, "XRTM_C_", -0.27f, 0.17f, 0.03f, ConsoleSegments, 1f);
            Label(c.transform, "XRTM_C_Time", "00:00:00", new Vector3(0.225f, 0.0005f, 0.03f), 0.09f, 0.018f, 0.011f);
            Label(c.transform, "XRTM_C_Title", "XR TIME MACHINE", new Vector3(-0.02f, 0.0005f, 0.115f), 0.4f, 0.012f, 0.0075f);
            Label(c.transform, "XRTM_C_Status", "", new Vector3(0f, 0.0005f, -0.112f), 0.5f, 0.012f, 0.0075f);
            Label(c.transform, "XRTM_C_PageName", "MEDIA", new Vector3(0.245f, 0.0005f, 0.112f), 0.06f, 0.01f, 0.006f);
        }

        static void BuildPalette(GameObject root, XrtmProjectConfig cfg)
        {
            Replace("XRTM_Palette");
            // parked far below the world; the runtime attaches it to an owner's or moderator's forearm, on their device only
            var p = Make("XRTM_Palette", root.transform, new Vector3(0, -1000, 0), Vector3.zero);
            var plate = Make("XRTM_P_Plate", p.transform, new Vector3(0, -0.003f, 0), Vector3.zero, false);
            Mesh(plate, XrtmKeys.PlateMesh("palette", 0.15f, 0.1f, 0.003f, 0.02f, 0.001f), XrtmKeys.Mat("Plate"), XrtmKeys.Mat("GoldDim"));
            foreach (var k in PaletteKeys()) BuildKey(p.transform, "XRTM_P_", k);
            Rail(p.transform, "XRTM_P_", -0.064f, 0.064f, -0.002f, PaletteSegments, 0.7f);
            Label(p.transform, "XRTM_P_Time", "00:00", new Vector3(0.03f, 0.0005f, -0.032f), 0.03f, 0.01f, 0.007f);
            // the palette's own little diorama stage: a 6 cm disc where the miniature of the selected layer plays
            var stage = Make("XRTM_P_Mini", p.transform, new Vector3(0, 0, 0.075f), Vector3.zero);
            Mesh(stage, XrtmKeys.PlateMesh("palette_stage", 0.06f, 0.06f, 0.003f, 0.03f, 0.0008f), XrtmKeys.Mat("Plinth"), XrtmKeys.Mat("Gold"));
        }

        static void BuildDiorama(GameObject root, XrtmProjectConfig cfg)
        {
            Replace("XRTM_Diorama");
            var parent = Anchor(cfg.diorama, root, out _);
            var d = Make("XRTM_Diorama", parent, cfg.diorama.Pos, cfg.diorama.Euler);
            var plinth = Make("XRTM_D_Plinth", d.transform, Vector3.zero, Vector3.zero, false);
            // a round pedestal at standing height (0.95 m), its top a stage 0.44 m across with a gold edge
            Mesh(plinth, XrtmKeys.PlateMesh("plinth", 0.44f, 0.44f, 0.95f, 0.22f, 0.004f), XrtmKeys.Mat("Plinth"), XrtmKeys.Mat("Gold"));
            Make("XRTM_D_Mount", d.transform, new Vector3(0, 0.951f, 0), Vector3.zero);
            Label(d.transform, "XRTM_D_Caption", "", new Vector3(0, 0.9515f, -0.185f), 0.38f, 0.03f, 0.014f);
        }

        static void BuildScreen(GameObject root, XrtmProjectConfig cfg)
        {
            Replace("XRTM_Screens");
            var s = Make("XRTM_Screens", root.transform, cfg.screen.Pos, cfg.screen.Euler, false);
            var w = Mathf.Max(1f, cfg.screen.width);
            var h = w * 9f / 16f;
            // a browser for YouTube (index.html player page) and web pages; a quad with a video player for CDN video.
            // each screen sits in a unit-scale holder: the runtime hides a screen by scaling its holder, never the screen
            var bh = Make("XRTM_Screen_Browser_Show", s.transform, Vector3.zero, Vector3.zero);
            bh.transform.localScale = new Vector3(0.0001f, 0.0001f, 0.0001f);
            var vh = Make("XRTM_Screen_Video_Show", s.transform, new Vector3(0, 0, 0.01f), Vector3.zero);
            vh.transform.localScale = new Vector3(0.0001f, 0.0001f, 0.0001f);
            var br = Make("XRTM_Screen_Browser", bh.transform, Vector3.zero, Vector3.zero);
            // a BS Browser is pageWidth / pixelsPerUnit units wide before its scale (1280 / 1200), as Sphererebro's presenter
            br.transform.localScale = Vector3.one * (w / (1280f / 1200f));
            var b = br.AddComponent<BS.BSBrowser>();
            var so = new SerializedObject(b);
            SetNum(so, "pageWidth", 1280); SetNum(so, "pageHeight", 720); SetNum(so, "pixelsPerUnit", 1200);
            var url = so.FindProperty("url"); if (url != null && url.propertyType == SerializedPropertyType.String) url.stringValue = "";
            so.ApplyModifiedPropertiesWithoutUndo();
            // the video: Unity's VideoPlayer drawing into its own unlit material, sound through a 3D AudioSource, driven by
            // a BS VideoPlayer (the same recipe as Sphererebro's talk screens)
            var vq = Make("XRTM_Screen_Video", vh.transform, Vector3.zero, Vector3.zero);
            var quad = GameObject.CreatePrimitive(PrimitiveType.Quad);
            vq.AddComponent<MeshFilter>().sharedMesh = quad.GetComponent<MeshFilter>().sharedMesh;
            UnityEngine.Object.DestroyImmediate(quad);
            var mr = vq.AddComponent<MeshRenderer>();
            mr.sharedMaterial = XrtmKeys.Mat("Screen");
            mr.shadowCastingMode = UnityEngine.Rendering.ShadowCastingMode.Off;
            vq.transform.localScale = new Vector3(w, h, 1);   // a quad shows its face to -Z: under the screens' turn, to the room
            var a = vq.AddComponent<AudioSource>();
            var uvp = vq.AddComponent<UnityEngine.Video.VideoPlayer>();
            uvp.playOnAwake = false; uvp.isLooping = false; uvp.waitForFirstFrame = true; uvp.skipOnDrop = true;
            uvp.renderMode = UnityEngine.Video.VideoRenderMode.MaterialOverride; uvp.targetMaterialRenderer = mr; uvp.targetMaterialProperty = "_BaseMap";
            uvp.audioOutputMode = UnityEngine.Video.VideoAudioOutputMode.AudioSource;
            uvp.SetTargetAudioSource(0, a);
            var vp = vq.AddComponent<BS.BSVideoPlayer>();
            var vso = new SerializedObject(vp);
            var route = vso.FindProperty("routeAudioThroughAudioSource"); if (route != null) route.boolValue = true;
            vso.ApplyModifiedPropertiesWithoutUndo();
            a.spatialBlend = 0.6f; a.minDistance = 25f; a.maxDistance = 200f; a.playOnAwake = false; a.rolloffMode = AudioRolloffMode.Linear;
        }

        // ---------------------------------------------------------------- remove and export

        public static void Remove(string attic)
        {
            Directory.CreateDirectory(attic);
            var names = new List<string>();
            foreach (var r in EditorSceneManager.GetActiveScene().GetRootGameObjects())
                foreach (var t in r.GetComponentsInChildren<Transform>(true))
                    if (t != null && (t.name == RootName || t.name.StartsWith("XRTM_")) && (t.parent == null || !t.parent.name.StartsWith("XRTM")))
                        names.Add(XrtmArchive.Path(t));
            File.WriteAllLines(Path.Combine(attic, "removed-objects.txt"), names);
            foreach (var n in names)
            {
                var go = XrtmArchive.Find(EditorSceneManager.GetActiveScene(), n);
                if (go != null) Undo.DestroyObjectImmediate(go);
            }
            EditorSceneManager.MarkSceneDirty(EditorSceneManager.GetActiveScene());
            XrtmLog.Info("removed " + names.Count + " XRTM object tree(s); list in " + attic);
        }

        /// <summary>Every object with a BS Object Id (name, path, active, layer, world transform, collider) for the simulator.</summary>
        public static void Export()
        {
            var sb = new StringBuilder("{\"scene\":\"" + EditorSceneManager.GetActiveScene().path + "\",\"objects\":[\n");
            var first = true;
            foreach (var r in EditorSceneManager.GetActiveScene().GetRootGameObjects())
                foreach (var id in r.GetComponentsInChildren<BS.BSObjectId>(true))
                {
                    var t = id.transform;
                    var col = t.GetComponent<Collider>();
                    var comps = string.Join(",", t.GetComponents<Component>().Where(c => c != null && c.GetType().Namespace == "BS" && !(c is BS.BSObjectId)).Select(c => "\"" + c.GetType().Name + "\""));
                    if (!first) sb.Append(",\n");
                    first = false;
                    sb.Append("{\"name\":\"").Append(Esc(t.name)).Append("\",\"path\":\"").Append(Esc(XrtmArchive.Path(t)))
                      .Append("\",\"active\":").Append(t.gameObject.activeInHierarchy ? "true" : "false")
                      .Append(",\"layer\":").Append(t.gameObject.layer)
                      .Append(",\"pos\":").Append(V(t.position)).Append(",\"rot\":").Append(V(t.eulerAngles)).Append(",\"scale\":").Append(V(t.lossyScale))
                      .Append(",\"ls\":").Append(V(t.localScale))
                      .Append(",\"collider\":").Append(col != null ? "true" : "false")
                      .Append(",\"components\":[").Append(comps).Append("]}");
                }
            sb.Append("\n]}\n");
            Directory.CreateDirectory(Path.GetDirectoryName(XrtmPaths.HierarchyExport));
            File.WriteAllText(XrtmPaths.HierarchyExport, sb.ToString());
            XrtmLog.Info("exported the scene's object ids to " + XrtmPaths.HierarchyExport);
        }

        static string Esc(string s) => s.Replace("\\", "\\\\").Replace("\"", "\\\"");
        static string V(Vector3 v) => string.Format(System.Globalization.CultureInfo.InvariantCulture, "[{0:0.####},{1:0.####},{2:0.####}]", v.x, v.y, v.z);
    }
}
