#!/usr/bin/env python3
"""Build a reproducible, allowlisted plugin archive from a clean Git checkout."""
import hashlib
import pathlib
import subprocess
import sys
import zipfile


def git(*args):
    return subprocess.check_output(['git', *args])


def main():
    if len(sys.argv) != 2:
        raise SystemExit('Usage: package.py OUTPUT.zip (run from repository root)')
    if git('status', '--porcelain', '--untracked-files=all').strip():
        raise SystemExit('Refusing to package a dirty checkout')
    commit = git('rev-parse', 'HEAD').decode().strip()
    required = ['manifest.json', 'plugin.js', 'README.md', 'NOTES.md', 'icon.png', 'LICENSE', 'NOTICE']
    paths = [(name, 'agent-stats/' + name) for name in required]
    tracked = git('ls-tree', '-r', '--name-only', commit, 'screenshots/').decode().splitlines()
    paths.extend((p, 'agent-stats/' + p) for p in tracked if p.endswith('.png'))
    # Read every required blob before creating the output so a missing file leaves no partial archive.
    blobs = [(dest, git('show', commit + ':' + source)) for source, dest in paths]
    blobs.append(('agent-stats/SOURCE.txt', (commit + '\n').encode()))
    output = pathlib.Path(sys.argv[1])
    with output.open('xb') as stream:
        with zipfile.ZipFile(stream, 'w', compression=zipfile.ZIP_STORED) as archive:
            for name, data in sorted(blobs):
                entry = zipfile.ZipInfo(name, date_time=(1980, 1, 1, 0, 0, 0))
                entry.create_system = 3
                entry.external_attr = 0o100644 << 16
                archive.writestr(entry, data)
    print(hashlib.sha256(output.read_bytes()).hexdigest(), output)


if __name__ == '__main__':
    main()
