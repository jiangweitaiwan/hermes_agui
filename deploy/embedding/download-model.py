"""Build-only verified public artifacts; no runtime download or HF credential."""
import hashlib
import json
from pathlib import Path
import urllib.request
import sys
manifest = json.loads(Path(sys.argv[1]).read_text())
out = Path(sys.argv[2])
for artifact in manifest['files']:
    target = out / artifact['path']
    target.parent.mkdir(parents=True, exist_ok=True)
    digest = hashlib.sha256()
    url = f"https://huggingface.co/{manifest['model']}/resolve/{manifest['revision']}/{artifact['path']}"
    with urllib.request.urlopen(url, timeout=120) as response, target.open('wb') as stream:
        while chunk := response.read(1024 * 1024):
            digest.update(chunk)
            stream.write(chunk)
    if digest.hexdigest() != artifact['sha256']:
        target.unlink()
        raise SystemExit('Artifact checksum mismatch')
(out / 'artifact-manifest.json').write_text(json.dumps(manifest, sort_keys=True, separators=(',', ':')))
