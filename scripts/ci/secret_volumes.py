"""In-memory Cloud Run Secret volume semantics; never mutate cloud resources."""
import json
from copy import deepcopy


def normalize_secret_volumes(spec):
    from scripts.ci.llm_rollout import require
    volumes = spec.get('volumes', [])
    by_name = {}
    for volume in volumes:
        name = volume.get('name')
        require(isinstance(name, str) and name and name not in by_name,
                'Invalid or duplicate Volume name')
        require('secret' not in volume or set(volume) == {'name', 'secret'},
                'Ambiguous Secret Volume definition')
        by_name[name] = volume
    references = {}
    for index, container in enumerate(spec['containers']):
        paths = []
        for mount in container.get('volumeMounts', []):
            name, path = mount.get('name'), mount.get('mountPath')
            require(isinstance(name, str) and name in by_name, 'VolumeMount references missing Volume')
            require(isinstance(path, str) and path.startswith('/') and path not in paths,
                    'Ambiguous VolumeMount path')
            paths.append(path)
            references.setdefault(name, []).append((index, path))
        for left in paths:
            require(not any(left != right and right.startswith(left.rstrip('/') + '/') for right in paths),
                    'Overlapping VolumeMount paths')
    canonical = {}
    for name, refs in references.items():
        if 'secret' in by_name[name]:
            # The reference graph gives each volume a stable, collision-free ID.
            canonical[name] = '@secret:' + json.dumps(sorted(refs), separators=(',', ':'))
    for container in spec['containers']:
        for mount in container.get('volumeMounts', []):
            mount['name'] = canonical.get(mount['name'], mount['name'])
    if 'volumes' in spec:
        result = []
        for name, volume in by_name.items():
            if 'secret' in volume and name not in references:
                continue
            entry = deepcopy(volume)
            entry['name'] = canonical.get(name, name)
            result.append(entry)
        names = [entry['name'] for entry in result]
        require(len(names) == len(set(names)), 'Ambiguous canonical Volume names')
        if result:
            spec['volumes'] = sorted(result, key=lambda entry: entry['name'])
        else:
            spec.pop('volumes')


def legacy_volume_witness(resource, approved, legacy_match):
    """Authenticate a renamed mounted volume using a retained historical name.

    A whole legacy hash is the authority. Candidates must also have exactly the
    observed semantics, so a retained volume mounted by a sidecar cannot vanish.
    Missing historical names deliberately fail closed.
    """
    from scripts.ci.llm_rollout import config_value, task
    spec = task(resource, True)
    semantic = config_value(resource, True, include_image=True)
    mounted = {m['name'] for c in spec['containers'] for m in c.get('volumeMounts', [])}
    for active in spec.get('volumes', []):
        if active['name'] not in mounted or 'secret' not in active:
            continue
        for old in spec.get('volumes', []):
            if old['name'] in mounted or 'secret' not in old:
                continue
            candidate = deepcopy(resource)
            target = task(candidate, True)
            replacement = deepcopy(active)
            replacement['name'] = old['name']
            target['volumes'] = [replacement if v['name'] == old['name'] else v
                                 for v in target['volumes'] if v['name'] != active['name']]
            for container in target['containers']:
                for mount in container.get('volumeMounts', []):
                    if mount['name'] == active['name']:
                        mount['name'] = old['name']
            if config_value(candidate, True, include_image=True) == semantic:
                witness = legacy_match(candidate, approved)
                if witness:
                    return witness
    return None
