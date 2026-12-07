"""探针：确认 Windows SAPI 在子进程里能不能用。

单独跑，不进测试套件 —— 它依赖具体机器的 PowerShell 环境，
换个机器结论就变了，不适合当回归测试。
    python scripts/_probe_sapi.py
"""
import subprocess
import sys

SCRIPTS = {
    "basic": "Write-Output hello",
    "add-type": "Add-Type -AssemblyName System.Speech; Write-Output ok",
    "voices": (
        "Add-Type -AssemblyName System.Speech; "
        "$s = New-Object System.Speech.Synthesis.SpeechSynthesizer; "
        "$s.GetInstalledVoices() | ForEach-Object { $_.VoiceInfo.Name + '|' + $_.VoiceInfo.Culture }"
    ),
}


def probe(name: str, script: str) -> None:
    try:
        proc = subprocess.run(
            ["powershell", "-NoProfile", "-NonInteractive", "-Command", script],
            capture_output=True, text=True, timeout=45,
            encoding="utf-8", errors="replace")
    except Exception as exc:
        print(f"{name:10} EXC {exc}")
        return
    print(f"{name:10} rc={proc.returncode}")
    if proc.stdout.strip():
        print(f"{'':10} out: {proc.stdout.strip()[:200]}")
    if proc.stderr.strip():
        print(f"{'':10} err: {proc.stderr.strip()[:300]}")


if __name__ == "__main__":
    print("python:", sys.version.split()[0])
    for name, script in SCRIPTS.items():
        probe(name, script)