#!/bin/sh
# Copy the package source into a Unity project's Packages/ (embedded), bring that editor to the front so it compiles,
# wait for the package assembly, then print any compile errors. Usage: sync-compile.sh <unity project> [window title regex]
SRC=/b/VRWorlds/XRTimeMachine/unity/com.powersimple.xrtm
P=${1:-/b/VRWorlds/AltspaceVR/Sphererebro/Sphererebro_AltspaceVR}
TITLE=${2:-Sphererebro}
DST=$P/Packages/com.powersimple.xrtm
mkdir -p "$DST"
# mirror (rsync isn't on Git Bash): copy changed files, then drop files the source no longer has
( cd "$SRC" && find . -type f ! -path '*/node_modules/*' ) | while read f; do
  if ! cmp -s "$SRC/$f" "$DST/$f"; then mkdir -p "$(dirname "$DST/$f")"; cp "$SRC/$f" "$DST/$f"; fi
done
( cd "$DST" && find . -type f ! -name '*.meta' ) | while read f; do [ -f "$SRC/$f" ] || { rm -f "$DST/$f" "$DST/$f.meta"; }; done
DLL="$P/Library/ScriptAssemblies/PowerSimple.Xrtm.Editor.dll"
NEWEST=$(find "$DST/Editor" -name '*.cs' -printf '%T@\n' | sort -n | tail -1 | cut -d. -f1)
dlltime() { [ -f "$DLL" ] && stat -c %Y "$DLL" || echo 0; }
if [ "$(dlltime)" -ge "$NEWEST" ]; then echo "compiled copy is current"; exit 0; fi
LOG="/c/Users/Ben Erwin/AppData/Local/Unity/Editor/Editor.log"
L0=$(wc -l < "$LOG")
for try in 1 2 3 4; do
  powershell -NoProfile -ExecutionPolicy Bypass -Command "\$t='$TITLE'; $(sed -n '4,20p' $P/tools/unity_focus.ps1 | sed 's/"Sphererebro"/$t/')" >/dev/null 2>&1
  for k in $(seq 1 30); do
    sleep 4
    if [ "$(dlltime)" -ge "$NEWEST" ]; then echo "compiled ($(date -d @$(dlltime) +%T))"; tail -n +$L0 "$LOG" | grep -E "error CS|warning CS[0-9]+: .*Xrtm" | sort -u | head -20; exit 0; fi
    if tail -n +$L0 "$LOG" | grep -q "error CS"; then echo "COMPILE ERRORS:"; tail -n +$L0 "$LOG" | grep "error CS" | sort -u | head -30; exit 1; fi
  done
done
echo "NO COMPILE HAPPENED"; tail -n +$L0 "$LOG" | tail -20; exit 2
