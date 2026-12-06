"""Explicit, independently qualified X model; never inherit the app Compose roots."""
from pathlib import Path
import stat
from contract import DIGEST, private_file_digest, require, trusted
import re
from operator_config import decode, exact, private_bytes, sha_bytes

CONFIG = Path('/etc/social-monitor/release/x-component.conf')
PROJECT = 'platform-social-monitor'
MODEL = Path('/etc/social-monitor/release/x-component.compose.json')
INITIAL_CONTAINER = 'feeabdc9fa5b3a828dc66dc7313d14a55a6acf48c60f36a73492a38d41d49983'
INITIAL_IMAGE = 'sha256:50c9e51f0930aafbffae5c6380bde9b80934c85df200ef1e1f06cb4f3d4d10aa'
INITIAL_CONFIG_HASH = '731fbe3c59788ea280d12106002e1dea8aa55adf7a06c51a337ee55f9563d8b4'
LEGACY_ROOTS = tuple('/srv/platform/projects/social-monitor/pipeline/' + name for name in (
    'compose.pipeline.yml', 'compose.x-image-e57.yml', 'compose.x-image-231421.yml',
    'compose.x-late-image-20261114.yml', 'compose.x-image-pr800-20261128.yml',
    'compose.x-image-simple-802-20261129.yml'))


def load():
    require(CONFIG.exists() or CONFIG.is_symlink(), 'x-component-unconfigured')
    raw = private_bytes(CONFIG, 65536, secret=True)
    require(stat.S_IMODE(CONFIG.stat().st_mode) == 0o600, 'x-component-config-mode')
    value = decode(raw, 65536)
    exact(value, ('version', 'project_directory', 'compose_files', 'env_files',
                  'initial_runtime_sha256', 'baseline_model_sha256'))
    require(type(value['version']) is int and value['version'] == 1, 'x-component-config-version')
    require(isinstance(value['compose_files'], list) and value['compose_files'] == [str(MODEL)],
            'x-component-roots')
    require(value['env_files'] == [], 'x-component-env-paths')
    require(all(isinstance(value[k], str) and re.fullmatch(DIGEST, value[k]) for k in
                ('initial_runtime_sha256', 'baseline_model_sha256')), 'x-component-qualification')
    directory = value['project_directory']
    paths = [directory, *value['compose_files'], *value['env_files']]
    require(all(isinstance(p, str) and Path(p).is_absolute() and str(Path(p)) == p
                and '..' not in Path(p).parts for p in paths), 'x-component-path')
    trusted(directory, directory=True)
    for path in value['compose_files'] + value['env_files']:
        trusted(path)
    require(stat.S_IMODE(MODEL.stat().st_mode) == 0o600, 'x-component-model-mode')
    checksum = sha_bytes(raw)
    require(private_file_digest(CONFIG) == checksum, 'x-component-config-changed')
    # Host.command always sets COMPOSE_DISABLE_ENV_FILE=1, including an explicit
    # empty env_files list. No automatic .env or caller OS environment is admitted.
    return {'project': PROJECT, 'project_directory': directory,
            'compose_files': value['compose_files'], 'env_files': value['env_files'],
            'initial_runtime_sha256': value['initial_runtime_sha256'],
            'baseline_model_sha256': value['baseline_model_sha256']}, checksum
