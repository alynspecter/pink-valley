"""Write site/manifest.json: size + short hash of every engine/data file.

The launcher uses the hash as a cache key, so after you rebuild any file
(and rerun this), players download only what changed.
"""
import hashlib
import json
import os

SITE = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'site')
out = {}
for folder in ('engine', 'data'):
    for name in sorted(os.listdir(os.path.join(SITE, folder))):
        p = os.path.join(SITE, folder, name)
        if not os.path.isfile(p) or name == 'manifest.json':
            continue
        h = hashlib.sha1()
        with open(p, 'rb') as f:
            for chunk in iter(lambda: f.read(1 << 20), b''):
                h.update(chunk)
        out[f'{folder}/{name}'] = {'size': os.path.getsize(p), 'hash': h.hexdigest()[:12]}
        size = os.path.getsize(p)
        if size > 95 * 1024 * 1024:
            print(f'WARNING: {folder}/{name} is {size/1e6:.0f} MB; GitHub rejects files over 100 MB')

json.dump({'files': out}, open(os.path.join(SITE, 'manifest.json'), 'w'), indent=1)
print(json.dumps(out, indent=1))
