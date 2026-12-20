"""Run a built TEI image offline, without exposing a host port. Synthetic inputs only."""
import json
import math
import re
import subprocess
import sys
import time

image = sys.argv[1]
if not re.fullmatch(r"(?:.+@)?sha256:[a-f0-9]{64}", image):
    raise SystemExit("Immutable serving image digest required")
subprocess.run(['docker', 'image', 'inspect', 'python:3.12-slim'], check=True, stdout=subprocess.DEVNULL)
results = []
for attempt in range(3):
    name = f'hermes-tei-offline-smoke-{attempt}'
    started = time.monotonic()
    subprocess.run(['docker', 'run', '-d', '--name', name, '--network', 'none', image], check=True, stdout=subprocess.DEVNULL)
    try:
        # A tiny client container shares TEI's offline network namespace; it has no egress.
        def request(path, body=None):
            code = "import urllib.request,json; r=urllib.request.urlopen(urllib.request.Request('http://127.0.0.1:8080' + " + repr(path) + ",data=" + (repr(json.dumps(body).encode()) if body else 'None') + ",headers={'Content-Type':'application/json'}),timeout=60); print(r.read().decode())"
            return subprocess.run(['docker', 'run', '--rm', '--network', f'container:{name}', '--entrypoint', 'python3', 'python:3.12-slim', '-c', code], capture_output=True, text=True)
        deadline = started + 240
        while True:
            response = request('/health')
            if response.returncode == 0:
                break
            if time.monotonic() >= deadline:
                raise RuntimeError('TEI readiness exceeded 240-second budget')
            time.sleep(1)
        ready = time.monotonic()
        response = request('/embed', {'inputs': ['Synthetic cache incident', 'Synthetic rollback'], 'normalize': True, 'truncate': False})
        if response.returncode:
            raise RuntimeError('TEI embed failed')
        first_response = time.monotonic()
        vectors = json.loads(response.stdout)
        assert len(vectors) == 2
        for vector in vectors:
            assert len(vector) == 1024 and all(isinstance(v, (int, float)) and math.isfinite(v) for v in vector)
            assert abs(math.sqrt(sum(v*v for v in vector)) - 1) <= .001
        assert vectors[0] != vectors[1]
        # Check batch order against individual calls; no vector is printed.
        for i, text in enumerate(['Synthetic cache incident', 'Synthetic rollback']):
            single = json.loads(request('/embed', {'inputs': [text], 'normalize': True, 'truncate': False}).stdout)[0]
            assert max(abs(a-b) for a,b in zip(single,vectors[i])) < .0001
        results.append({'attempt': attempt+1, 'readyMs': (ready-started)*1000, 'firstResponseMs': (first_response-ready)*1000})
    finally:
        subprocess.run(['docker', 'rm', '-f', name], check=True, stdout=subprocess.DEVNULL)
print(json.dumps({'image': image, 'offline': True, 'results': results}))
