import subprocess, sys
reqs = [l.strip() for l in open("/opt/GPT-SoVITS/requirements.txt") if l.strip() and not l.startswith("--")]
bad = []
if subprocess.run([sys.executable, "-m", "uv", "pip", "install", "--system", "-q", *reqs]).returncode:
    for r in reqs:
        if subprocess.run([sys.executable, "-m", "uv", "pip", "install", "--system", "-q", r]).returncode:
            bad.append(r)
print("skipped:", bad or "none")
