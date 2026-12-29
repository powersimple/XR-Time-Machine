// XR Time Machine: Assets/XRTM/xrtm.project.json, read on the editor side (placement of the scene objects).
// The same file is written into script.js as window.XRTM_CONFIG for the runtime.
using System;
using System.IO;
using UnityEngine;

namespace XRTM.Editor
{
    [Serializable]
    public class XrtmProjectConfig
    {
        [Serializable]
        public class Place
        {
            public string anchor = "";
            public float[] position = { 0, 0, 0 };
            public float[] rotation = { 0, 0, 0 };
            public float scale = 1f;
            public float width = 8f;
            public Vector3 Pos => V(position);
            public Vector3 Euler => V(rotation);
            static Vector3 V(float[] a) => a != null && a.Length >= 3 ? new Vector3(a[0], a[1], a[2]) : Vector3.zero;
        }

        public int xrtm = 1;
        public bool enabled = true;
        public string world = "";
        public Place console = new Place();
        public Place diorama = new Place { position = new[] { 2f, 0f, 2f } };
        public Place screen = new Place { position = new[] { 0f, 4f, 10f }, width = 8f };

        public static XrtmProjectConfig Load()
        {
            var p = XrtmPaths.Abs(XrtmPaths.ProjectConfig);
            if (!File.Exists(p)) return new XrtmProjectConfig();
            try
            {
                var c = JsonUtility.FromJson<XrtmProjectConfig>(File.ReadAllText(p));
                return c ?? new XrtmProjectConfig();
            }
            catch (Exception e)
            {
                XrtmLog.Warn(XrtmPaths.ProjectConfig + " couldn't be read (" + e.Message + "); using defaults");
                return new XrtmProjectConfig();
            }
        }
    }
}
