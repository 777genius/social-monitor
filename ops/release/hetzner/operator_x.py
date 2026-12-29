"""Independently bind the entire X artifact ZIP to exact successful main CI."""
from contract import require
from frontend_authority import _artifact
from operator_github import GitHub, REPO


def authority(config, runner, binding):
    gh = GitHub(config, runner)
    sha, run_id = binding['sha'], binding['ci_run_id']
    require(gh.main() == sha, 'x-not-current-main')
    run = gh.run(run_id, sha)
    jobs, legacy, repo = gh.jobs(run), gh.legacy(), gh.get('')
    require(repo.get('full_name') == REPO and type(repo.get('id')) is int, 'x-repository')
    artifact = _artifact(gh, run, repo['id'], component='x-collector')
    require(artifact['ci_run_attempt'] == binding['ci_run_attempt']
            and artifact['artifact_sha256'] == binding['archive_sha256']
            and artifact['artifact_bytes'] == int(binding['archive_bytes']), 'x-ci-artifact-binding')
    final_repo = gh.get('')
    require(gh.main() == sha and gh.run(run_id, sha) == run and gh.jobs(run) == jobs
            and gh.legacy() == legacy and final_repo.get('id') == repo['id']
            and final_repo.get('full_name') == REPO
            and _artifact(gh, run, repo['id'], component='x-collector') == artifact,
            'x-ci-race')
    config.recheck()
    return {'policy': 'x-component-ci-v1', 'artifact': artifact}
