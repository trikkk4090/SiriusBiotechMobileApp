"""Produce an amd64 release from four application-specific image tags and a file allowlist."""
from pathlib import Path
import hashlib
import io
import json
import subprocess
import tarfile
import tempfile

root = Path(__file__).resolve().parents[1]
out = root / 'build'
out.mkdir(exist_ok=True)
files = [
    'start-vps.sh', 'compose.vps.yaml', 'README.md', 'deploy/Caddyfile', 'deploy/run.sh',
    'deploy/storage.sh', 'deploy/import.sh', 'deploy/sirius-vps.service', 'deploy/gmail.yaml',
    'deploy/smtp.yaml', 'deploy/setup-smtp.sh',
    'backend/pg/bootstrap.sql', 'backend/pg/bootstrap-runtime.sql', 'backend/pg/guard-storage.sh',
]
images = ['sirius-vps-api:1', 'sirius-vps-backup:1', 'sirius-vps-db:17', 'sirius-vps-proxy:2']


def docker(*args):
    subprocess.run(['docker', *args], cwd=root, check=True)


def checksum(path):
    with path.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def add_text(archive, name, data):
    entry = tarfile.TarInfo(name)
    entry.mode = 0o755 if name.endswith('.sh') else 0o644
    entry.size = len(data)
    archive.addfile(entry, io.BytesIO(data))


def package():
    docker('compose', '-f', 'compose.vps.yaml', 'config', '-q')
    docker('compose', '-f', 'compose.vps.yaml', '-f', 'deploy/smtp.yaml', 'config', '-q')
    for target, tag in zip(('ai', 'maintenance'), images):
        docker('build', '--target', target, '-f', 'backend/Dockerfile.main', '-t', tag, 'backend')
    docker('tag', 'postgres:17-bookworm', images[2])
    docker('tag', 'caddy:2-alpine', images[3])
    target = out / 'Sirius-VPS-linux-amd64.tar'
    with tempfile.TemporaryDirectory(dir=out) as directory:
        bundle = Path(directory) / target.name
        layers = Path(directory) / 'images.tar'
        docker('image', 'save', '-o', str(layers), *images)
        with tarfile.open(layers) as archive:
            manifest = json.load(archive.extractfile('manifest.json'))
            if {tag for image in manifest for tag in (image.get('RepoTags') or [])} != set(images):
                raise ValueError('Unexpected docker image set')
            for image in manifest:
                config = json.load(archive.extractfile(image['Config']))
                if (config['architecture'], config['os']) != ('amd64', 'linux'):
                    raise ValueError('Expected Linux x86-64 images')
        hashes = []
        with tarfile.open(bundle, 'w') as archive:
            for name in files:
                content = (root / name).read_bytes().replace(b'\r\n', b'\n')
                add_text(archive, name, content)
                hashes.append(f'{hashlib.sha256(content).hexdigest()}  {name}\n')
            archive.add(layers, 'images.tar')
            hashes.append(f'{checksum(layers)}  images.tar\n')
            add_text(archive, 'SHA256SUMS', ''.join(hashes).encode())
        bundle.replace(target)
    digest = checksum(target)
    target.with_suffix('.tar.sha256').write_text(f'{digest}  {target.name}\n', encoding='ascii', newline='\n')
    print(target, target.stat().st_size, digest)


if __name__ == '__main__':
    package()
