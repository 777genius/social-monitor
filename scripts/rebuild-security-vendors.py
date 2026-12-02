#!/usr/bin/env python3
"""Rebuild the two pinned security forks offline; default verifies exact bytes."""
import base64
import hashlib
import io
import json
import struct
import sys
import tarfile
import zlib
from pathlib import Path, PurePosixPath

ROOT = Path(__file__).resolve().parent.parent
CONFIGS = (
    ('engine.io-client-6.6.8.tgz', 'sha512-DPN6+2uNi3A2cbSR3gqJepLVOnSQmbaJT4USgU+TgGPczEqLQT0i6t05jHrf4TT6rcxABrGp/1As0FyqwIZlGg==',
     'engine.io-client-6.6.8+social.monitor.2.patch', '05f842fcefe66cebab3a1d71b636a16327fbd5dca140d6bc8d0927227da8aaa5',
     'engine.io-client-6.6.8+social.monitor.2.tgz', 'engine.io-client', '6.6.8+social.monitor.2'),
    ('mapbox-node-pre-gyp-2.0.3.tgz', 'sha512-uwPAhccfFJlsfCxMYTwOdVfOz3xqyj8xYL3zJj8f0pb30tLohnnFPhLuqp4/qoEz8sNxe4SESZedcBojRefIzg==',
     'mapbox-node-pre-gyp-2.0.3+social.monitor.3.patch', 'dc70cf0b132ca45ee2f2a1416fcf3dd2be9b41f32e655e42355f1a4ed0037ff8',
     'mapbox-node-pre-gyp-2.0.3+social.monitor.3.tgz', '@mapbox/node-pre-gyp', '2.0.3+social.monitor.3'),
)

def apply_patch(files, patch):
    lines = patch.decode('utf-8').splitlines(keepends=True)
    i = 0
    changed = set()
    while i < len(lines):
        if not lines[i].startswith('--- a/package/') or i + 1 >= len(lines):
            raise ValueError('invalid patch header')
        path = lines[i][6:].rstrip('\n')
        if lines[i + 1] != f'+++ b/{path}\n' or path not in files or path in changed:
            raise ValueError('invalid patch target')
        changed.add(path)
        original = files[path].decode('utf-8').splitlines(keepends=True)
        output, at = [], 0
        i += 2
        while i < len(lines) and lines[i].startswith('@@ '):
            import re
            match = re.fullmatch(r'@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@[^\n]*\n', lines[i])
            if not match:
                raise ValueError('invalid hunk')
            old_count = int(match.group(2) or 1)
            new_count = int(match.group(4) or 1)
            old_start = int(match.group(1)) - (0 if old_count == 0 else 1)
            if old_start < at or old_start > len(original):
                raise ValueError('out-of-order hunk')
            output.extend(original[at:old_start])
            if int(match.group(3)) != len(output) + (0 if new_count == 0 else 1):
                raise ValueError('invalid new hunk offset')
            at = old_start
            removed = added = 0
            i += 1
            while i < len(lines) and not lines[i].startswith(('@@ ', '--- a/package/')):
                line = lines[i]
                if not line or line[0] not in ' +-':
                    raise ValueError('invalid hunk line')
                if line[0] in ' -':
                    if at >= len(original) or original[at] != line[1:]:
                        raise ValueError('patch context mismatch')
                    at += 1
                    removed += 1
                if line[0] in ' +':
                    output.append(line[1:])
                    added += 1
                i += 1
            if removed != old_count or added != new_count:
                raise ValueError('hunk count mismatch')
        output.extend(original[at:])
        files[path] = ''.join(output).encode('utf-8')
    return files

def stored_gzip(data):
    # RFC 1952 header and RFC 1951 stored blocks: independent of zlib versions.
    out = bytearray(b'\x1f\x8b\x08\x00\x00\x00\x00\x00\x00\xff')
    if not data:
        chunks = [b'']
    else:
        chunks = [data[i:i + 65535] for i in range(0, len(data), 65535)]
    for i, chunk in enumerate(chunks):
        out.append(1 if i == len(chunks) - 1 else 0)
        out.extend(struct.pack('<HH', len(chunk), len(chunk) ^ 0xffff))
        out.extend(chunk)
    out.extend(struct.pack('<II', zlib.crc32(data) & 0xffffffff, len(data) & 0xffffffff))
    return bytes(out)

def rebuild(source, patch, expected_sri, expected_patch, expected_name, expected_version):
    actual_sri = 'sha512-' + base64.b64encode(hashlib.sha512(source).digest()).decode('ascii')
    if actual_sri != expected_sri or hashlib.sha256(patch).hexdigest() != expected_patch:
        raise ValueError('source or patch integrity mismatch')
    files, modes = {}, {}
    with tarfile.open(fileobj=io.BytesIO(source), mode='r:gz') as archive:
        for member in archive:
            path = PurePosixPath(member.name)
            if (not member.isfile() or path.is_absolute() or '..' in path.parts or
                    member.name != path.as_posix() or '\\' in member.name or
                    len(path.parts) < 2 or path.parts[0] != 'package' or
                    member.name in files or member.size > 16 * 1024 * 1024):
                raise ValueError('unsafe source archive')
            content = archive.extractfile(member).read()
            files[member.name] = content
            modes[member.name] = member.mode & 0o777
            if len(files) > 5000 or sum(map(len, files.values())) > 64 * 1024 * 1024:
                raise ValueError('source archive too large')
    apply_patch(files, patch)
    manifest = json.loads(files['package/package.json'])
    if manifest.get('name') != expected_name or manifest.get('version') != expected_version:
        raise ValueError('fork identity mismatch')
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode='w', format=tarfile.USTAR_FORMAT) as output:
        for name in sorted(files):
            entry = tarfile.TarInfo(name)
            entry.size, entry.mode, entry.mtime = len(files[name]), modes[name], 0
            entry.uid = entry.gid = 0
            entry.uname = entry.gname = ''
            output.addfile(entry, io.BytesIO(files[name]))
    return stored_gzip(buffer.getvalue())

def verify_lock(manifest, lock, name, version, target, artifact):
    expected_ref = f'file:vendor/{target}'
    entry = lock.get('packages', {}).get('node_modules/' + name, {})
    root_entry = lock.get('packages', {}).get('', {})
    expected_sri = 'sha512-' + base64.b64encode(hashlib.sha512(artifact).digest()).decode('ascii')
    if (manifest.get('devDependencies', {}).get(name) != expected_ref or
            manifest.get('overrides', {}).get(name) != '$' + name or
            root_entry.get('devDependencies', {}).get(name) != expected_ref or
            entry.get('version') != version or entry.get('resolved') != expected_ref or
            entry.get('integrity') != expected_sri):
        raise ValueError('fork manifest or lock mismatch')


def main(args):
    if args:
        raise ValueError('this gate accepts no arguments')
    manifest = json.loads((ROOT / 'package.json').read_text())
    lock = json.loads((ROOT / 'package-lock.json').read_text())
    for src, sri, patch, patch_sha, target, name, version in CONFIGS:
        paths = (ROOT / 'vendor/upstream' / src, ROOT / 'vendor/patches' / patch, ROOT / 'vendor' / target)
        if any(path.is_symlink() or not path.is_file() for path in paths):
            raise ValueError('vendor inputs must be regular files')
        artifact = rebuild(paths[0].read_bytes(), paths[1].read_bytes(), sri, patch_sha, name, version)
        if paths[2].read_bytes() != artifact:
            raise ValueError(f'fork differs from deterministic rebuild: {target}')
        verify_lock(manifest, lock, name, version, target, artifact)
        print(f'{target}: deterministic rebuild and lock match')

if __name__ == '__main__':
    try:
        main(sys.argv[1:])
    except (OSError, ValueError, KeyError, tarfile.TarError) as error:
        print(f'vendor security rebuild failed: {error}', file=sys.stderr)
        sys.exit(1)
