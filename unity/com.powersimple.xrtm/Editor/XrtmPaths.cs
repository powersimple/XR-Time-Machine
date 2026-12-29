// XR Time Machine: where things live, in every project (one uniform layout).
using System;
using System.IO;
using UnityEditor;
using UnityEngine;

namespace XRTM.Editor
{
    public static class XrtmPaths
    {
        public const string PackageName = "com.powersimple.xrtm";
        public const string Version = "1.0.0";

        // The single source (the XR-Time-Machine repo). Per machine, so other machines can point elsewhere.
        const string SourcePrefKey = "XRTM.SourcePath";
        public const string DefaultSource = @"B:\VRWorlds\XRTimeMachine\unity\com.powersimple.xrtm";

        public static string ProjectRoot => Path.GetDirectoryName(Application.dataPath);
        public static string InstalledPackage => Path.Combine(ProjectRoot, "Packages", PackageName);

        /// <summary>The package folder this code is running from (installed copy or a file: reference).</summary>
        public static string RunningPackage
        {
            get
            {
                var info = UnityEditor.PackageManager.PackageInfo.FindForAssembly(typeof(XrtmPaths).Assembly);
                return info != null ? info.resolvedPath : InstalledPackage;
            }
        }

        public static string Source
        {
            get => EditorPrefs.GetString(SourcePrefKey, DefaultSource);
            set => EditorPrefs.SetString(SourcePrefKey, value);
        }

        // Uniform per-project content place.
        public const string AssetsRoot = "Assets/XRTM";
        public const string ContentRoot = "Assets/XRTM/Content";
        public const string RecordingsRoot = "Assets/XRTM/Recordings";
        public const string ProjectConfig = "Assets/XRTM/xrtm.project.json";
        public const string WebRootScript = "Assets/WebRoot/script.js";

        /// <summary>Unity ignores folders ending in ~: uninstalled content and backups go here, never deleted.</summary>
        public static string Attic => Path.Combine(ProjectRoot, "XRTM~");

        public static string RuntimeDist => Path.Combine(RunningPackage, "Runtime~", "dist", "xrtm.js");
        public static string HierarchyExport => Path.Combine(ProjectRoot, "Logs", "xrtm.hierarchy.json");
        public static string LogFile => Path.Combine(ProjectRoot, "Logs", "XRTM.txt");

        public static string Abs(string assetPath) => Path.Combine(ProjectRoot, assetPath.Replace('/', Path.DirectorySeparatorChar));
        public static string Stamp() => DateTime.Now.ToString("yyyyMMdd-HHmmss");
    }

    public static class XrtmLog
    {
        public static void Info(string msg)
        {
            Debug.Log("[XRTM] " + msg);
            Write(msg);
        }

        public static void Warn(string msg)
        {
            Debug.LogWarning("[XRTM] " + msg);
            Write("WARN " + msg);
        }

        public static void Error(string msg)
        {
            Debug.LogError("[XRTM] " + msg);
            Write("ERROR " + msg);
        }

        static void Write(string msg)
        {
            try
            {
                Directory.CreateDirectory(Path.GetDirectoryName(XrtmPaths.LogFile));
                File.AppendAllText(XrtmPaths.LogFile, DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss ") + msg + Environment.NewLine);
            }
            catch { /* logging must never break a menu */ }
        }
    }
}
