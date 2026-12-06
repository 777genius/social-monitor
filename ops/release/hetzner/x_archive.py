"""X-only CI ZIP custody and image policy; backend migration policy stays mandatory."""
import hashlib
import json
import os
import shutil
from pathlib import Path
import stat
import subprocess
import sys
import tempfile
import zipfile
sys.path.insert(0, str(Path(__file__).resolve().parent))
from archive import hash_stream, inspect_image
from bounds import Budget, PROCESS_SECONDS
from contract import Denied, canonical, digest, require, sync_dir

SDK = 'Scweet=5.8.3;SQLAlchemy=2.1.9;curl_cffi=0.17.0'
GUARD = '/usr/local/lib/social-monitor/x-launch-guard.py'
MODULES = ('session_refresh', 'session_identity_verifier', 'verified_session_provisioning',
           'sqlite_verified_session_repository')
ROOT = 'app/apps/x-collector/src/x_collector/'
LIMIT = 10_000_000_000


def guard_source():
    here = Path(__file__).resolve().parent
    return (here / 'x-launch-guard.py' if here == Path('/opt/social-monitor-release') else
            here.parent.parent / 'deploy/production-runtime/x-launch-guard.py')


def image_environment_digest(value):
    value = [] if value is None else value
    require(isinstance(value, list) and all(isinstance(v, str) and '=' in v and v.split('=', 1)[0]
                                          for v in value), 'x-image-environment')
    require(len({v.split('=', 1)[0] for v in value}) == len(value), 'x-image-environment')
    return digest(sorted(value))


def publish_artifact(source, destination, checksum, reason, budget=None):
    """Publish without replacement; a concurrent identical publication is idempotent."""
    try:
        os.link(source, destination)
    except FileExistsError:
        try:
            fd = os.open(destination, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        except OSError:
            raise Denied(reason) from None
        with os.fdopen(fd, 'rb') as existing:
            require(stat.S_ISREG(os.fstat(existing.fileno()).st_mode), reason)
            require(hash_stream(existing, budget) == checksum, reason)
    sync_dir(destination.parent)


def unpack(path, checksum, image, sha, run, attempt, destination, scratch=None):
    budget = Budget()
    with path.open('rb') as stream:
        require(hash_stream(stream, budget) == checksum, 'x-artifact-digest')
    with zipfile.ZipFile(path) as bundle:
        entries = bundle.infolist()
        require(len(entries) == 2 and {e.filename for e in entries} == {'image.tar', 'manifest.json'}
                and all(not e.is_dir() and not e.flag_bits & 1 and
                        stat.S_IFMT(e.external_attr >> 16) in (0, stat.S_IFREG) for e in entries),
                'x-artifact-members')
        metadata = bundle.getinfo('manifest.json')
        require(0 < metadata.file_size <= 65536, 'x-artifact-manifest-size')
        from operator_config import decode
        manifest = decode(bundle.read(metadata), 65536)
        require(set(manifest) == {'sha256', 'imageId', 'revision', 'runId', 'runAttempt'}
                and manifest == {'sha256': manifest['sha256'], 'imageId': image, 'revision': sha,
                                 'runId': run, 'runAttempt': attempt}, 'x-artifact-manifest')
        entry = bundle.getinfo('image.tar')
        require(0 < entry.file_size <= LIMIT and entry.compress_size > 0
                and entry.file_size <= max(65536, entry.compress_size * 100), 'x-artifact-expansion')
        require(shutil.disk_usage(path.parent).free >= entry.file_size + 2 * 1024**3, 'disk-space')
        fd, name = tempfile.mkstemp(prefix='.x-image-', dir=scratch or path.parent)
        try:
            total, hasher = 0, hashlib.sha256()
            with os.fdopen(fd, 'wb') as output, bundle.open(entry) as source:
                while chunk := source.read(65536):
                    budget.check(); total += len(chunk)
                    require(total <= entry.file_size, 'x-artifact-size')
                    hasher.update(chunk); output.write(chunk)
                output.flush(); os.fsync(output.fileno())
            tar_hash = 'sha256:' + hasher.hexdigest()
            require(total == entry.file_size and hasher.hexdigest() == manifest['sha256'], 'x-tar-digest')
            config, files, graph = inspect_image(Path(name), tar_hash, image, sha, run,
                                                (ROOT.rstrip('/'), GUARD.lstrip('/')))
            labels, settings = config['config'].get('Labels') or {}, config['config']
            require(graph['kind'] == 'oci-manifest' and config.get('os') == 'linux'
                    and config.get('architecture') == 'amd64', 'x-image-platform')
            require(labels.get('social-monitor.component') == 'x-collector'
                    and labels.get('social-monitor.ci-run-attempt') == attempt
                    and labels.get('social-monitor.x-sdk') == SDK, 'x-image-labels')
            require(settings.get('User') == '1000:1000'
                    and settings.get('WorkingDir') == '/app/apps/x-collector'
                    and settings.get('Entrypoint') == ['python', GUARD, 'container-exec']
                    and settings.get('Cmd') == ['python', '-m', 'x_collector'], 'x-image-runtime')
            environment = image_environment_digest(settings.get('Env'))
            expected = [ROOT + m + '.py' for m in MODULES] + [GUARD.lstrip('/')]
            require(all(files.get(p, (None,))[0] == 'file' for p in expected), 'x-image-modules')
            guard_hash = hashlib.sha256(guard_source().read_bytes()).hexdigest()
            require(files[GUARD.lstrip('/')][1] == guard_hash, 'x-image-guard')
            publish_artifact(name, destination, tar_hash, 'x-tar-custody', budget)
            return {'image_env_sha256': environment,
                    'image_graph': graph, 'tar_sha256': tar_hash, 'tar_bytes': total, 'sdk': SDK,
                    'source_files': {p: files[p][1] for p in expected}}
        finally:
            os.unlink(name)


def inspect_bundle(path, checksum, image, sha, run, attempt, destination):
    require(stat.S_ISREG(path.lstat().st_mode), 'x-artifact-regular')
    # The parent owns inspection scratch so a killed parser cannot leave full image
    # TARs behind. Published custody stays outside this disposable directory.
    with tempfile.TemporaryDirectory(prefix='.x-inspect-', dir=destination.parent) as scratch:
        try:
            result = subprocess.run([sys.executable, '-I', '-B', str(Path(__file__).resolve()),
                str(path), checksum, image, sha, run, attempt, str(destination), scratch],
                stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=PROCESS_SECONDS,
                env={'PATH': '/usr/bin:/bin', 'LC_ALL': 'C'}, check=False)
        except subprocess.TimeoutExpired:
            raise Denied('x-artifact-deadline') from None
    try:
        answer = json.loads(result.stdout)
    except (ValueError, UnicodeDecodeError):
        raise Denied('x-artifact-invalid') from None
    require(isinstance(answer, dict), 'x-artifact-invalid')
    require(result.returncode == 0, answer.get('denied', 'x-artifact-invalid'))
    return answer


if __name__ == '__main__':
    try:
        answer = unpack(Path(sys.argv[1]), *sys.argv[2:7], Path(sys.argv[7]), Path(sys.argv[8]))
        sys.stdout.buffer.write(canonical(answer))
    except Exception as error:
        sys.stdout.buffer.write(canonical({'denied': str(error) if isinstance(error, Denied)
                                          else 'x-artifact-invalid'}))
        sys.exit(1)
