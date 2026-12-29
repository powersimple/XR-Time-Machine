// XR Time Machine: the top menu. Every item is also reachable unattended through XrtmAutomation.
using System.IO;
using UnityEditor;
using UnityEngine;

namespace XRTM.Editor
{
    public static class XrtmMenu
    {
        const string M = "XR Time Machine/";

        // ---- install
        [MenuItem(M + "Install or Repair in This Project", false, 1)]
        static void Install() => XrtmInstaller.InstallOrRepair(true);

        [MenuItem(M + "Update from Source", false, 2)]
        static void Update()
        {
            if (XrtmInstaller.UpdateFromSource(true))
                EditorUtility.DisplayDialog("XR Time Machine", "Updated from:\n" + XrtmPaths.Source + "\n\nThen run Install or Repair to rewrite script.js.", "OK");
        }

        [MenuItem(M + "Set Source Folder…", false, 3)]
        static void SetSource()
        {
            var p = EditorUtility.OpenFolderPanel("The com.powersimple.xrtm package source", XrtmPaths.Source, "");
            if (!string.IsNullOrEmpty(p)) { XrtmPaths.Source = p; XrtmLog.Info("source set to " + p); }
        }

        [MenuItem(M + "Uninstall…", false, 4)]
        static void Uninstall()
        {
            var choice = EditorUtility.DisplayDialogComplex("Uninstall XR Time Machine",
                "This takes the XR Time Machine blocks out of script.js and the XRTM objects out of the open scene.\n\n" +
                "Nothing is deleted: everything taken out is moved to XRTM~/ in the project folder.\n\n" +
                "Also take this project's XR Time Machine content (Assets/XRTM) and the package itself?",
                "Everything (content + package)", "Cancel", "Code and objects only");
            if (choice == 1) return;
            XrtmInstaller.Uninstall(choice == 0, choice == 0, true);
        }

        // ---- hierarchy
        [MenuItem(M + "Hierarchy/Build All", false, 20)] static void HBuild() => XrtmHierarchy.BuildAll(true);
        [MenuItem(M + "Hierarchy/Add Console", false, 21)] static void HConsole() => XrtmHierarchy.Build(XrtmHierarchy.Part.Console, true);
        [MenuItem(M + "Hierarchy/Add Hand Palette", false, 22)] static void HPalette() => XrtmHierarchy.Build(XrtmHierarchy.Part.Palette, true);
        [MenuItem(M + "Hierarchy/Add Diorama", false, 23)] static void HDiorama() => XrtmHierarchy.Build(XrtmHierarchy.Part.Diorama, true);
        [MenuItem(M + "Hierarchy/Add Media Screen", false, 24)] static void HScreen() => XrtmHierarchy.Build(XrtmHierarchy.Part.Screen, true);
        [MenuItem(M + "Hierarchy/Rebuild Keys", false, 40)] static void HKeys() => XrtmHierarchy.BuildAll(true);
        [MenuItem(M + "Hierarchy/Remove XRTM Objects", false, 41)]
        static void HRemove()
        {
            if (EditorUtility.DisplayDialog("XR Time Machine", "Take the XRTM objects out of the open scene? (A record goes to XRTM~/.)", "Remove", "Cancel"))
                XrtmHierarchy.Remove(Path.Combine(XrtmPaths.Attic, "removed-" + XrtmPaths.Stamp()));
        }

        // ---- content
        [MenuItem(M + "Content/New Show…", false, 60)] static void NewShow() => XrtmContent.NewShowDialog();
        [MenuItem(M + "Content/Validate Content", false, 61)] static void Validate() => XrtmContent.ValidateAll(true);
        [MenuItem(M + "Content/Open Content Folder", false, 62)]
        static void OpenContent()
        {
            XrtmInstaller.EnsureFolders();
            EditorUtility.RevealInFinder(XrtmPaths.Abs(XrtmPaths.ContentRoot));
        }
        [MenuItem(M + "Content/Archive Event…", false, 80)] static void Archive() => XrtmArchive.Dialog();

        // ---- script
        [MenuItem(M + "Script/Write Script Block", false, 100)] static void Write() => XrtmInstaller.WriteScriptBlock(true);
        [MenuItem(M + "Script/Turn On in World", false, 101)] static void On() => XrtmInstaller.SetEnabled(true);
        [MenuItem(M + "Script/Turn Off in World", false, 102)] static void Off() => XrtmInstaller.SetEnabled(false);
        [MenuItem(M + "Script/Show Status", false, 103)]
        static void Status() => EditorUtility.DisplayDialog("XR Time Machine", XrtmScriptBlock.Status(XrtmPaths.Abs(XrtmPaths.WebRootScript), XrtmPaths.RuntimeDist), "OK");

        // ---- test
        [MenuItem(M + "Test/Doctor (Health Check)", false, 120)] static void Doctor() => XrtmDoctor.Run(true);
        [MenuItem(M + "Test/Export Hierarchy for the Simulator", false, 121)] static void Export() => XrtmHierarchy.Export();
        [MenuItem(M + "Test/Review Shots of the Controls", false, 122)] static void Shots() => XrtmShots.Run();

        // ---- about
        [MenuItem(M + "Open Guide", false, 200)]
        static void Guide()
        {
            var g = Path.Combine(XrtmPaths.RunningPackage, "Documentation~", "guide.md");
            if (File.Exists(g)) EditorUtility.OpenWithDefaultApp(g); else XrtmLog.Warn("no guide at " + g);
        }

        [MenuItem(M + "About", false, 201)]
        static void About() => EditorUtility.DisplayDialog("XR Time Machine " + XrtmPaths.Version,
            "Record, replay, layer and present in AltspaceVR worlds.\n\nPackage: " + XrtmPaths.RunningPackage + "\nSource: " + XrtmPaths.Source +
            "\n\n" + XrtmScriptBlock.Status(XrtmPaths.Abs(XrtmPaths.WebRootScript), XrtmPaths.RuntimeDist), "OK");
    }
}
