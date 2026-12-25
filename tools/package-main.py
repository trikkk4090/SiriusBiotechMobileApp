"""Build two self-contained distributions, using an explicit allowlist."""
from pathlib import Path
from zipfile import ZipFile, ZIP_DEFLATED, ZIP_STORED
import json
import tarfile

root = Path(__file__).resolve().parents[1]
out = root / 'build'
out.mkdir(exist_ok=True)
common = [
    'SERVER.md', 'SECURITY.md', 'compose.main.yaml', 'compose.posix.yaml', 'start-server.cmd', 'start-server.sh',
    'tools/check-access.mjs',
    'tools/start-server.ps1', 'backend/pg/bootstrap.sql', 'server-config/server.env.example',
    'backend/Dockerfile.main', 'backend/Dockerfile.main.dockerignore',
    'backend/ai/NOTICE.txt', 'backend/ai/LICENSE-APACHE-2.0.txt',
]
source = [
    'backend/' + f for f in [
        'package.json', 'pnpm-lock.yaml', 'pg/database.mjs', 'pg/schema.sql', 'pg/migrate.mjs', 'pg/http.mjs',
        'pg/meetings.mjs', 'pg/api.mjs', 'pg/routes.mjs', 'pg/content.mjs', 'pg/auth.mjs', 'pg/panel.mjs',
        'program.mjs', 'push.mjs', 'pg/program.mjs', 'pg/push.mjs',
        'pg/import.py', 'pg/index.html', 'pg/panel.js',
        'server.mjs', 'admission.mjs', 'limits.mjs', 'media.mjs', 'check_media.py', 'storage.mjs', 'meetings.mjs', 'venue-routing.mjs', 'recommendations.mjs',
        'python.mjs', 'mail.mjs', 'mail.py', 'main/start.mjs', 'main/health.mjs',
        'demo/admin.css', 'demo/admin.js', 'demo/index.html', 'demo/stand.mjs',
        'ai/requirements.txt', 'ai/worker.py', 'ai/config.json', 'ai/SHA256SUMS',
        'ai/sirius/__init__.py', 'ai/sirius/clusters.json', 'ai/sirius/clusters.py',
        'ai/sirius/input_text.py', 'ai/sirius/predict.py', 'ai/sirius/runtime.py',
        'ai/model/encoder_config/config.json',
        'ai/model/tokenizer/special_tokens_map.json', 'ai/model/tokenizer/tokenizer.json',
        'ai/model/tokenizer/tokenizer_config.json', 'ai/model/tokenizer/vocab.txt',
    ]
]
weights = root / 'backend/ai/model'
checkpoint = weights / 'best.safetensors'
weight_files = sorted(weights.glob('best.safetensors.part-*'))
if not weight_files and checkpoint.is_file():
    weight_files = [checkpoint]
if not weight_files:
    raise SystemExit('Missing SiriusAI weights')
source += [path.relative_to(root).as_posix() for path in weight_files]
apk = root / 'app/build/outputs/apk/debug/app-debug.apk'
images = out / 'main-images.tar'

def package(name, files, offline=False):
    target = out / name
    temp = target.with_suffix('.tmp')
    with ZipFile(temp, 'w', compression=ZIP_DEFLATED, compresslevel=1) as archive:
        for file in files:
            if file.endswith('.sh'):
                # A Windows checkout can otherwise break /bin/sh on the target host.
                archive.writestr(file, (root / file).read_bytes().replace(b'\r\n', b'\n'))
            else:
                archive.write(root / file, file)
        archive.write(apk, 'Sirius-Biotech.apk')
        if offline:
            archive.write(images, 'main-images.tar', compress_type=ZIP_STORED)
    temp.replace(target)
    print(target.name, target.stat().st_size, flush=True)

with tarfile.open(images) as tar:
    manifest = json.load(tar.extractfile('manifest.json'))
    assert {tag for image in manifest for tag in (image.get('RepoTags') or [])} == {
        'sirius-main-api:postgres', 'postgres:17-bookworm', 'axllent/mailpit:v1.35.1'}
    for image in manifest:
        config = json.load(tar.extractfile(image['Config']))
        assert config['architecture'] == 'amd64' and config['os'] == 'linux'
package('Sirius-Main-Offline-x64.zip', common, offline=True)
package('Sirius-Main-Source.zip', common + source)
