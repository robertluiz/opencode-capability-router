"""Download the Linux x64 package from the latest official Rune Desktop release."""

import hashlib
import json
from pathlib import Path
import subprocess
import sys

repo = "anomalyco/opencode-rune"
curl = ["curl", "--fail", "--silent", "--show-error", "--location", "--retry", "3", "--proto", "=https"]
release = json.loads(subprocess.check_output([*curl, f"https://api.github.com/repos/{repo}/releases/latest"]))
tag = release["tag_name"]
name = f"OpenCode-Rune-{tag.removeprefix('v')}-linux-x64.deb"
asset, = [item for item in release["assets"] if item["name"] == name]
destination = Path(sys.argv[1])
print(f"Downloading Rune Desktop {tag}: {name}", flush=True)
subprocess.run([*curl, "--output", str(destination), asset["browser_download_url"]], check=True)
with destination.open("rb") as package:
    digest = "sha256:" + hashlib.file_digest(package, "sha256").hexdigest()
if digest != asset["digest"]:
    sys.exit(f"SHA-256 mismatch for {name}")
