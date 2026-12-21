"""Assemble separate, checksummed source downloads without executing upstream code."""
import argparse
from concurrent.futures import ThreadPoolExecutor
import hashlib
import json
import pathlib
import re
import subprocess
import tarfile
import tempfile

ROOT = pathlib.Path(__file__).resolve().parents[2]
LOCK = ROOT / 'scripts/release/resolver-sources.lock'
BASELINE = ROOT / 'shared/yt-dlp.json'
GUIDE = ROOT / 'scripts/release/resolver-sources.md'


def collect(output, cache):
    pins = json.loads(BASELINE.read_text())
    rows = [line.split() for line in LOCK.read_text().splitlines()]
    names = {name for _, name, _ in rows}
    required = {'yt-dlp-' + pins['version'] + '.tar.gz',
                'pyinstaller-' + pins['pyinstaller']['version'] + '.tar.gz'}
    if len(names) != len(rows) or not required <= names:
        raise ValueError('Duplicate or outdated resolver source pins')

    with tempfile.TemporaryDirectory(dir=output.parent) as temp:
        work = pathlib.Path(temp)

        def download(row):
            digest, name, url = row
            if not re.fullmatch(r'[\w.-]+\.tar\.(gz|xz)', name) or not url.startswith('https://'):
                raise ValueError('Invalid source pin: ' + name)
            file = (cache or work) / name
            if not cache:
                subprocess.run(['curl', '-q', '-fsSL', '--proto', '=https', '--retry', '2',
                                '--max-time', '300', '--max-filesize', '100000000',
                                '--output', str(file), url], check=True)
            if file.is_symlink() or hashlib.sha256(file.read_bytes()).hexdigest() != digest:
                raise ValueError('Source digest mismatch: ' + name)
            return file

        with ThreadPoolExecutor(max_workers=5) as pool:
            files = list(pool.map(download, rows))
        archive = work / 'resolver-sources.tar'
        with tarfile.open(archive, 'w', format=tarfile.USTAR_FORMAT) as package:
            for file in [GUIDE, LOCK, BASELINE, *files]:
                entry = tarfile.TarInfo(file.name)
                entry.size = file.stat().st_size
                with file.open('rb') as source:
                    package.addfile(entry, source)
        archive.replace(output)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('output', type=pathlib.Path)
    parser.add_argument('--cache', type=pathlib.Path, help='Offline directory of pinned archives')
    args = parser.parse_args()
    collect(args.output, args.cache)
