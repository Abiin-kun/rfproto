#!/usr/bin/env python3
"""Fails if code in an APK references a class that will not exist at runtime.

A library can call another library it does not declare as a dependency; the
build succeeds, and the app crashes with NoClassDefFoundError when that code
first runs. This lists every class the APK's code references that is defined
neither in the APK nor in the platform's android.jar.

usage: linkcheck.py APK ANDROID_JAR DEXDUMP
"""
import re
import subprocess
import sys
import zipfile
from collections import defaultdict

# Classes that reference missing ones but that this app never loads, or that
# only touch newer platform classes behind an SDK version check.
ALLOWED_REFERRERS = (
    "com/journeyapps/barcodescanner/ScanContract",  # needs androidx.activity
    "com/google/zxing/integration/android/IntentIntegrator",  # androidx.fragment
    "kotlinx/coroutines/debug/AgentPremain",  # a desktop JVM agent
    "androidx/core/view/accessibility/AccessibilityNodeInfoCompat$Selection",
)

MEMBER = re.compile(r"(L[^;\s\[]+;)\.[\w$<>-]+:")
TYPE = re.compile(r"\[*(L[^;\s]+;)\s*//\s*type@")
CLASS = re.compile(r"^\s*Class descriptor\s*:\s*'(L[^;]+;)'")
SUPER = re.compile(r"^\s*(?:Superclass|#\d+)\s*:\s*'\[*(L[^;]+;)'")


def main():
    apk, jar, dexdump = sys.argv[1:4]
    dump = subprocess.run([dexdump, "-d", apk], capture_output=True, text=True,
                          errors="replace", check=True).stdout
    platform = {n[:-6] for n in zipfile.ZipFile(jar).namelist() if n.endswith(".class")}
    defined = set()
    refs = defaultdict(set)
    current = None
    for line in dump.splitlines():
        m = CLASS.match(line)
        if m:
            current = m.group(1)[1:-1]
            defined.add(current)
            continue
        found = [m.group(1) for m in MEMBER.finditer(line)]
        m = SUPER.match(line) or TYPE.search(line)
        if m:
            found.append(m.group(1))
        for d in found:
            refs[d[1:-1]].add(current)
    if not defined:
        sys.exit("dexdump found no classes in " + apk)
    bad = 0
    for name in sorted(refs):
        if name in defined or name in platform:
            continue
        users = sorted(u for u in refs[name] if u and not u.startswith(ALLOWED_REFERRERS))
        if users:
            bad += 1
            print(f"missing {name.replace('/', '.')}, used by "
                  + ", ".join(u.replace("/", ".") for u in users))
    print(f"{len(defined)} classes checked, {bad} with missing references")
    sys.exit(1 if bad else 0)


if __name__ == "__main__":
    main()
