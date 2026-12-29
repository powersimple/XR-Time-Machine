// XR Time Machine: procedural controls. Ben's rule: no square or boxy buttons, ever. Keys are low pills or rounds,
// a matt black cap with a thin gold chamfer and the legend in gold ON the key (an inlaid glyph, or small text for
// words). A warm glow ring around the foot shows "lit". Meshes and materials are saved as assets under
// Assets/XRTM/Generated so the scene keeps them. Nothing here adds a script to a scene object: the app would load a
// custom MonoBehaviour as a missing script.
using System.Collections.Generic;
using System.IO;
using System.Linq;
using UnityEditor;
using UnityEngine;

namespace XRTM.Editor
{
    public enum Glyph { None, Play, Pause, PlayPause, Stop, Rec, Back, Fwd, ToStart, ToEnd, Mark, Up, Down, Left, Right, Dot, Ring, Plus, Minus, Cross, Check }

    public static class XrtmKeys
    {
        public const string GenRoot = "Assets/XRTM/Generated";
        public const string MeshDir = GenRoot + "/Meshes";
        public const string MatDir = GenRoot + "/Materials";

        // --- palette (Ben: elegant, small, discreet; gold on matt black; nothing glowing white)
        public static readonly Color CapBlack = new Color(0.035f, 0.035f, 0.04f);
        public static readonly Color Gold = new Color(0.83f, 0.64f, 0.29f);
        public static readonly Color GoldDim = new Color(0.55f, 0.42f, 0.2f);
        public static readonly Color Ember = new Color(1.0f, 0.55f, 0.18f);
        public static readonly Color RecRed = new Color(0.72f, 0.12f, 0.1f);
        public static readonly Color Plate = new Color(0.06f, 0.06f, 0.07f);

        static readonly Dictionary<string, Material> mats = new Dictionary<string, Material>();

        public static Material Mat(string name)
        {
            if (mats.TryGetValue(name, out var m) && m != null) return m;
            Directory.CreateDirectory(XrtmPaths.Abs(MatDir));
            var path = MatDir + "/XRTM_" + name + ".mat";
            m = AssetDatabase.LoadAssetAtPath<Material>(path);
            var lit = Shader.Find("Universal Render Pipeline/Lit") ?? Shader.Find("Standard");
            var unlit = Shader.Find("Universal Render Pipeline/Unlit") ?? Shader.Find("Unlit/Color");
            if (m == null)
            {
                m = new Material(name == "Glow" || name == "GhostLine" || name == "Screen" || name == "Legend" ? unlit : lit) { name = "XRTM_" + name };
                AssetDatabase.CreateAsset(m, path);
            }
            switch (name)
            {
                case "KeyCap": Set(m, CapBlack, 0f, 0.28f); break;          // matt black
                case "Gold": Set(m, Gold, 1f, 0.72f); break;                // brushed gold chamfer and legends
                case "GoldDim": Set(m, GoldDim, 1f, 0.5f); break;           // rails, hairlines
                case "Rec": Set(m, RecRed, 0f, 0.45f); break;               // the one red thing: the record dot
                case "Plate": Set(m, Plate, 0.2f, 0.35f); break;            // the console's plate
                case "Glow": SetUnlit(m, Ember * 0.9f); break;              // lit ring: warm, never white
                case "Ghost": SetTransparent(m, new Color(0.95f, 0.82f, 0.6f, 0.35f)); break;
                case "GhostLine": SetUnlit(m, new Color(0.9f, 0.7f, 0.35f)); break;
                case "Plinth": Set(m, new Color(0.08f, 0.08f, 0.09f), 0.1f, 0.4f); break;
                case "Screen": SetUnlit(m, Color.white); break;
                case "Legend": SetUnlit(m, Gold * 1.15f); break;             // glyphs and dots: readable in a dark dome             // the video player draws onto it
            }
            EditorUtility.SetDirty(m);
            mats[name] = m;
            return m;
        }

        static void Set(Material m, Color c, float metal, float smooth)
        {
            if (m.HasProperty("_BaseColor")) m.SetColor("_BaseColor", c);
            if (m.HasProperty("_Color")) m.SetColor("_Color", c);
            if (m.HasProperty("_Metallic")) m.SetFloat("_Metallic", metal);
            if (m.HasProperty("_Smoothness")) m.SetFloat("_Smoothness", smooth);
            if (m.HasProperty("_Glossiness")) m.SetFloat("_Glossiness", smooth);
            m.enableInstancing = true;
        }

        static void SetUnlit(Material m, Color c)
        {
            if (m.HasProperty("_BaseColor")) m.SetColor("_BaseColor", c);
            if (m.HasProperty("_Color")) m.SetColor("_Color", c);
            m.enableInstancing = true;
        }

        static void SetTransparent(Material m, Color c)
        {
            Set(m, c, 0f, 0.6f);
            if (m.HasProperty("_Surface"))
            {
                m.SetFloat("_Surface", 1f);
                m.SetFloat("_Blend", 0f);
                m.SetOverrideTag("RenderType", "Transparent");
                m.SetInt("_SrcBlend", (int)UnityEngine.Rendering.BlendMode.SrcAlpha);
                m.SetInt("_DstBlend", (int)UnityEngine.Rendering.BlendMode.OneMinusSrcAlpha);
                m.SetInt("_ZWrite", 0);
                m.EnableKeyword("_SURFACE_TYPE_TRANSPARENT");
                m.renderQueue = (int)UnityEngine.Rendering.RenderQueue.Transparent;
            }
        }

        // ---------- outlines

        /// <summary>A rounded rectangle in XZ, counter-clockwise seen from above. r = min(w,d)/2 gives a pill (or a disc).</summary>
        public static List<Vector2> RoundRect(float w, float d, float r, int seg = 10)
        {
            r = Mathf.Min(r, Mathf.Min(w, d) * 0.5f);
            var hw = w * 0.5f - r;
            var hd = d * 0.5f - r;
            var pts = new List<Vector2>();
            var centers = new[] { new Vector2(hw, hd), new Vector2(-hw, hd), new Vector2(-hw, -hd), new Vector2(hw, -hd) };
            for (var c = 0; c < 4; c++)
                for (var i = 0; i <= seg; i++)
                {
                    var a = (c * 90f + 90f * i / seg) * Mathf.Deg2Rad;
                    var p = centers[c] + new Vector2(Mathf.Cos(a), Mathf.Sin(a)) * r;
                    if (pts.Count == 0 || (pts[pts.Count - 1] - p).sqrMagnitude > 1e-12f) pts.Add(p);
                }
            if ((pts[0] - pts[pts.Count - 1]).sqrMagnitude < 1e-12f) pts.RemoveAt(pts.Count - 1);
            return pts;
        }

        static List<Vector2> Inset(List<Vector2> pts, float by)
        {
            // convex outline: move every point toward the centroid along the averaged edge normal
            var n = pts.Count;
            var o = new List<Vector2>(n);
            for (var i = 0; i < n; i++)
            {
                var a = pts[(i - 1 + n) % n]; var b = pts[i]; var c = pts[(i + 1) % n];
                var n1 = new Vector2(-(b - a).y, (b - a).x).normalized;
                var n2 = new Vector2(-(c - b).y, (c - b).x).normalized;
                var nm = (n1 + n2).normalized;
                var cos = Mathf.Max(0.3f, Vector2.Dot(nm, n1));
                o.Add(b + nm * (by / cos));
            }
            return o;
        }

        // ---------- the key cap: body (submesh 0, black) + chamfer (submesh 1, gold)

        public static Mesh KeyMesh(string id, float w, float d, float h, float chamfer)
        {
            var path = MeshDir + "/XRTM_key_" + id + ".asset";
            var outline = RoundRect(w, d, Mathf.Min(w, d) * 0.5f, 12);
            var top = Inset(outline, chamfer);
            var v = new List<Vector3>(); var body = new List<int>(); var gold = new List<int>();
            var n = outline.Count;
            void Band(List<Vector2> lo, float ylo, List<Vector2> hi, float yhi, List<int> into)
            {
                for (var i = 0; i < n; i++)
                {
                    var j = (i + 1) % n;
                    var b = v.Count;
                    v.Add(new Vector3(lo[i].x, ylo, lo[i].y)); v.Add(new Vector3(lo[j].x, ylo, lo[j].y));
                    v.Add(new Vector3(hi[j].x, yhi, hi[j].y)); v.Add(new Vector3(hi[i].x, yhi, hi[i].y));
                    into.AddRange(new[] { b, b + 2, b + 1, b, b + 3, b + 2 });
                }
            }
            Band(outline, 0f, outline, h - chamfer, body);          // straight wall
            Band(outline, h - chamfer, top, h, gold);                 // the gold chamfer
            var c0 = v.Count;                                         // flat top (convex fan)
            v.Add(new Vector3(0, h, 0));
            foreach (var p in top) v.Add(new Vector3(p.x, h, p.y));
            for (var i = 0; i < n; i++) body.AddRange(new[] { c0, c0 + 1 + (i + 1) % n, c0 + 1 + i });
            return Save(path, v, new[] { body, gold });
        }

        /// <summary>A flat annulus around a key's foot (the lit ring).</summary>
        public static Mesh RingMesh(string id, float w, float d, float inner, float outer)
        {
            var path = MeshDir + "/XRTM_ring_" + id + ".asset";
            var a = RoundRect(w + inner * 2, d + inner * 2, Mathf.Min(w, d) * 0.5f + inner, 12);
            var b = RoundRect(w + outer * 2, d + outer * 2, Mathf.Min(w, d) * 0.5f + outer, 12);
            var v = new List<Vector3>(); var t = new List<int>();
            var n = a.Count;
            for (var i = 0; i < n; i++) { v.Add(new Vector3(a[i].x, 0.0004f, a[i].y)); v.Add(new Vector3(b[i].x, 0.0004f, b[i].y)); }
            for (var i = 0; i < n; i++)
            {
                var j = (i + 1) % n;
                t.AddRange(new[] { i * 2, j * 2 + 1, i * 2 + 1, i * 2, j * 2, j * 2 + 1 });
            }
            return Save(path, v, new[] { t });
        }

        /// <summary>A slab with rounded corners and a hairline gold bevel: console plates, the palette, rails.</summary>
        public static Mesh PlateMesh(string id, float w, float d, float h, float r, float bevel)
        {
            var path = MeshDir + "/XRTM_plate_" + id + ".asset";
            var outline = RoundRect(w, d, r, 10);
            var top = Inset(outline, bevel);
            var v = new List<Vector3>(); var body = new List<int>(); var gold = new List<int>();
            var n = outline.Count;
            for (var i = 0; i < n; i++)
            {
                var j = (i + 1) % n; var b = v.Count;
                v.Add(new Vector3(outline[i].x, 0, outline[i].y)); v.Add(new Vector3(outline[j].x, 0, outline[j].y));
                v.Add(new Vector3(outline[j].x, h - bevel, outline[j].y)); v.Add(new Vector3(outline[i].x, h - bevel, outline[i].y));
                body.AddRange(new[] { b, b + 2, b + 1, b, b + 3, b + 2 });
                b = v.Count;
                v.Add(new Vector3(outline[i].x, h - bevel, outline[i].y)); v.Add(new Vector3(outline[j].x, h - bevel, outline[j].y));
                v.Add(new Vector3(top[j].x, h, top[j].y)); v.Add(new Vector3(top[i].x, h, top[i].y));
                gold.AddRange(new[] { b, b + 2, b + 1, b, b + 3, b + 2 });
            }
            var c0 = v.Count;
            v.Add(new Vector3(0, h, 0));
            foreach (var p in top) v.Add(new Vector3(p.x, h, p.y));
            for (var i = 0; i < n; i++) body.AddRange(new[] { c0, c0 + 1 + (i + 1) % n, c0 + 1 + i });
            // underside
            var u0 = v.Count;
            v.Add(new Vector3(0, 0, 0));
            foreach (var p in outline) v.Add(new Vector3(p.x, 0, p.y));
            for (var i = 0; i < n; i++) body.AddRange(new[] { u0, u0 + 1 + i, u0 + 1 + (i + 1) % n });
            return Save(path, v, new[] { body, gold });
        }

        /// <summary>A unit bar from x=0 to x=1 (scale X to show progress), pill-ended in XZ.</summary>
        public static Mesh BarMesh(string id, float d, float h)
        {
            var path = MeshDir + "/XRTM_bar_" + id + ".asset";
            var v = new List<Vector3>(); var t = new List<int>();
            void Quad(Vector3 a, Vector3 b, Vector3 c, Vector3 e) { var i = v.Count; v.Add(a); v.Add(b); v.Add(c); v.Add(e); t.AddRange(new[] { i, i + 1, i + 2, i, i + 2, i + 3 }); }
            var hd = d * 0.5f;
            Quad(new Vector3(0, h, -hd), new Vector3(0, h, hd), new Vector3(1, h, hd), new Vector3(1, h, -hd));
            Quad(new Vector3(0, 0, -hd), new Vector3(0, h, -hd), new Vector3(1, h, -hd), new Vector3(1, 0, -hd));
            Quad(new Vector3(1, 0, hd), new Vector3(1, h, hd), new Vector3(0, h, hd), new Vector3(0, 0, hd));
            return Save(path, v, new[] { t });
        }

        // ---------- glyphs: flat gold inlays on the key face, in a unit box (-0.5..0.5) scaled by the key

        public static List<List<Vector2>> GlyphPolys(Glyph g)
        {
            var o = new List<List<Vector2>>();
            List<Vector2> P(params float[] xy) { var l = new List<Vector2>(); for (var i = 0; i < xy.Length; i += 2) l.Add(new Vector2(xy[i], xy[i + 1])); return l; }
            List<Vector2> Disc(float cx, float cy, float r, int s = 20) { var l = new List<Vector2>(); for (var i = 0; i < s; i++) { var a = i * Mathf.PI * 2 / s; l.Add(new Vector2(cx + Mathf.Cos(a) * r, cy + Mathf.Sin(a) * r)); } return l; }
            List<Vector2> Bar(float x0, float y0, float x1, float y1) => P(x0, y0, x1, y0, x1, y1, x0, y1);
            List<Vector2> TriR(float x0, float x1, float hh) => P(x0, -hh, x1, 0, x0, hh);
            List<Vector2> TriL(float x0, float x1, float hh) => P(x1, -hh, x1, hh, x0, 0);
            switch (g)
            {
                case Glyph.Play: o.Add(TriR(-0.3f, 0.38f, 0.38f)); break;
                case Glyph.Pause: o.Add(Bar(-0.28f, -0.36f, -0.08f, 0.36f)); o.Add(Bar(0.08f, -0.36f, 0.28f, 0.36f)); break;
                case Glyph.PlayPause: o.Add(TriR(-0.42f, 0.06f, 0.3f)); o.Add(Bar(0.14f, -0.3f, 0.24f, 0.3f)); o.Add(Bar(0.32f, -0.3f, 0.42f, 0.3f)); break;
                case Glyph.Stop: o.Add(RoundRect(0.56f, 0.56f, 0.06f, 4).Select(p => p).ToList()); break;
                case Glyph.Rec: o.Add(Disc(0, 0, 0.3f, 28)); break;
                case Glyph.Back: o.Add(TriL(-0.44f, 0f, 0.3f)); o.Add(TriL(0f, 0.44f, 0.3f)); break;
                case Glyph.Fwd: o.Add(TriR(-0.44f, 0f, 0.3f)); o.Add(TriR(0f, 0.44f, 0.3f)); break;
                case Glyph.ToStart: o.Add(Bar(-0.4f, -0.32f, -0.3f, 0.32f)); o.Add(TriL(-0.28f, 0.36f, 0.32f)); break;
                case Glyph.ToEnd: o.Add(TriR(-0.36f, 0.28f, 0.32f)); o.Add(Bar(0.3f, -0.32f, 0.4f, 0.32f)); break;
                case Glyph.Mark: o.Add(P(0, -0.38f, 0.3f, 0, 0, 0.38f, -0.3f, 0)); break;
                case Glyph.Up: o.Add(P(-0.34f, -0.2f, 0.34f, -0.2f, 0, 0.26f)); break;
                case Glyph.Down: o.Add(P(-0.34f, 0.2f, 0, -0.26f, 0.34f, 0.2f)); break;
                case Glyph.Left: o.Add(TriL(-0.26f, 0.2f, 0.34f)); break;
                case Glyph.Right: o.Add(TriR(-0.2f, 0.26f, 0.34f)); break;
                case Glyph.Dot: o.Add(Disc(0, 0, 0.14f, 16)); break;
                case Glyph.Plus: o.Add(Bar(-0.36f, -0.07f, 0.36f, 0.07f)); o.Add(Bar(-0.07f, -0.36f, 0.07f, 0.36f)); break;
                case Glyph.Minus: o.Add(Bar(-0.36f, -0.07f, 0.36f, 0.07f)); break;
                case Glyph.Cross:
                    o.Add(Rot(Bar(-0.4f, -0.06f, 0.4f, 0.06f), 45)); o.Add(Rot(Bar(-0.4f, -0.06f, 0.4f, 0.06f), -45)); break;
                case Glyph.Check: o.Add(Rot(Bar(-0.06f, -0.06f, 0.46f, 0.06f), 50).Select(p => p + new Vector2(-0.1f, -0.2f)).ToList());
                    o.Add(Rot(Bar(-0.24f, -0.06f, 0.06f, 0.06f), -40).Select(p => p + new Vector2(-0.1f, -0.2f)).ToList()); break;
                case Glyph.Ring:
                    for (var i = 0; i < 14; i++) { var a0 = i * Mathf.PI * 2 / 14; var a1 = (i + 0.6f) * Mathf.PI * 2 / 14;
                        o.Add(P(Mathf.Cos(a0) * 0.36f, Mathf.Sin(a0) * 0.36f, Mathf.Cos(a1) * 0.36f, Mathf.Sin(a1) * 0.36f,
                                Mathf.Cos(a1) * 0.24f, Mathf.Sin(a1) * 0.24f, Mathf.Cos(a0) * 0.24f, Mathf.Sin(a0) * 0.24f)); }
                    break;
            }
            return o;
        }

        static List<Vector2> Rot(List<Vector2> pts, float deg)
        {
            var r = deg * Mathf.Deg2Rad; var c = Mathf.Cos(r); var s = Mathf.Sin(r);
            return pts.Select(p => new Vector2(p.x * c - p.y * s, p.x * s + p.y * c)).ToList();
        }

        /// <summary>The glyph as a flat inlay of size `size` (metres) lying on y=0 (place it just above the key's face).</summary>
        public static Mesh GlyphMesh(Glyph g, float size)
        {
            var path = MeshDir + "/XRTM_glyph_" + g + "_" + Mathf.RoundToInt(size * 10000) + ".asset";
            var v = new List<Vector3>(); var t = new List<int>();
            foreach (var poly in GlyphPolys(g))
            {
                // every glyph polygon is convex: fan from its first point. Make it counter-clockwise seen from above (+Y).
                var area = 0f;
                for (var i = 0; i < poly.Count; i++) { var a = poly[i]; var b = poly[(i + 1) % poly.Count]; area += a.x * b.y - b.x * a.y; }
                var pts = area < 0 ? Enumerable.Reverse(poly).ToList() : poly;
                var b0 = v.Count;
                foreach (var p in pts) v.Add(new Vector3(p.x * size, 0, p.y * size));
                for (var i = 1; i < pts.Count - 1; i++) t.AddRange(new[] { b0, b0 + i + 1, b0 + i });
            }
            return Save(path, v, new[] { t });
        }

        static Mesh Save(string path, List<Vector3> v, IList<List<int>> subs)
        {
            Directory.CreateDirectory(XrtmPaths.Abs(MeshDir));
            var m = AssetDatabase.LoadAssetAtPath<Mesh>(path);
            var fresh = m == null;
            if (fresh) m = new Mesh();
            m.Clear();
            m.name = Path.GetFileNameWithoutExtension(path);
            m.SetVertices(v);
            m.subMeshCount = subs.Count;
            for (var i = 0; i < subs.Count; i++) m.SetTriangles(subs[i], i);
            m.RecalculateNormals();
            m.RecalculateBounds();
            m.RecalculateTangents();
            if (fresh) AssetDatabase.CreateAsset(m, path); else EditorUtility.SetDirty(m);
            return m;
        }
    }
}
