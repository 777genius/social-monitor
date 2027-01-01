"""OAuth prepared import admission; unrendered candidate always refuses real admission."""
import datetime as dt
import hashlib
import re
from pathlib import Path
from render_guard import decode, need

MODE = 'import-reddit-oauth-prepared'
PROFILE = Path('/usr/local/lib/social-monitor/current-source-guard/reddit-oauth-qualified-profile.json')
MANIFEST = Path('/usr/local/lib/social-monitor/current-source-guard/reddit-oauth-qualified-manifest.json')
JOURNALS = Path('/var/lib/platform/social-monitor/collection/reddit-oauth-qualified-journals')
PROFILE_SHA = 'UNRENDERED_AUTHENTIC_PROFILE'
FROZEN_PROFILE = None
SHA = r'[0-9a-f]{64}'
UUID = r'[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}'


def selected(value, key):
    need(type(value) is dict and set(value) == {'manifestSha256', 'manifest', 'image', 'inputHostRoot'}
         and type(value['manifestSha256']) is str and re.fullmatch(SHA, value['manifestSha256'])
         and type(value['image']) is str and re.fullmatch('sha256:' + SHA, value['image'])
         and type(value['inputHostRoot']) is str and re.fullmatch(
             r'/var/lib/platform/social-monitor/reddit-oauth-inputs/[A-Za-z0-9_-]{1,96}', value['inputHostRoot']),
         'OAuth qualified profile required')
    manifest = value['manifest']
    need(type(manifest) is dict and manifest.get('schemaVersion') == 1
         and manifest.get('mode') == 'reddit-oauth-prepared'
         and all(type(manifest.get(k)) is str and re.fullmatch(SHA, manifest[k]) for k in
                 ('datasetSha256', 'eligibilityManifestSha256', 'overridesSha256', 'bindingConfigSha256')),
         'OAuth exact manifest required')
    scope = manifest.get('scope')
    need(type(scope) is dict and set(scope) == {'tenantId','workspaceId','interestId','sourceBindingId','providerKey'}
         and scope['providerKey'] == 'reddit'
         and all(type(scope[k]) is str and re.fullmatch(UUID, scope[k]) for k in
                 ('tenantId','workspaceId','interestId','sourceBindingId')), 'OAuth exact scope required')
    policy = manifest.get('scanPolicy')
    need(type(policy) is dict and set(policy) == {'id','intervalSeconds','freshnessSeconds','retryBudget'}
         and type(policy['id']) is str and re.fullmatch(UUID, policy['id'])
         and all(type(policy[k]) is int and (0 if k == 'retryBudget' else 1) <= policy[k] <=
                 (100 if k == 'retryBudget' else 31536000) for k in ('intervalSeconds','freshnessSeconds','retryBudget')),
         'OAuth exact scan policy required')
    parts = manifest.get('partitions')
    need(type(parts) is list and 1 <= len(parts) <= 10000 and type(key) is str and re.fullmatch(SHA, key), 'OAuth partition required')
    matches = [p for p in parts if type(p) is dict and p.get('key') == key]
    need(len(matches) == 1, 'OAuth partition ambiguous')
    part = matches[0]
    need(type(part.get('planSha256')) is str and re.fullmatch(SHA, part['planSha256'])
         and type(part.get('day')) is str and re.fullmatch(r'[0-9]{4}-[0-9]{2}-[0-9]{2}', part['day']), 'OAuth plan changed')
    dt.date.fromisoformat(part['day'])
    ids = part.get('selectedIds')
    need(type(ids) is list and 1 <= len(ids) <= 100 and all(type(x) is str and re.fullmatch(r't3_[a-z0-9]{4,12}', x) for x in ids)
         and ids == sorted(set(ids)), 'OAuth identities changed')
    return part


def profile(custody):
    need(re.fullmatch(SHA, PROFILE_SHA) is not None, 'OAuth profile not qualified')
    raw = custody.public(PROFILE)
    need(hashlib.sha256(raw).hexdigest() == PROFILE_SHA, 'OAuth profile changed')
    value = decode(raw.decode())
    need(FROZEN_PROFILE is not None and value == FROZEN_PROFILE, 'OAuth frozen profile changed')
    manifest = custody.public(MANIFEST)
    need(hashlib.sha256(manifest).hexdigest() == value['manifestSha256']
         and decode(manifest.decode()) == value['manifest'], 'OAuth manifest changed')
    return value


def validate_with_profile(value, values, pairs, attempt, until, now):
    part = selected(value, values.get('import'))
    fields = {'mode','date','artifact','image','before','watchdog','credential_deadline','import','plan_sha256','claim_sha256','manifest_sha256'}
    day = dt.date.fromisoformat(part['day'])
    need(len(values) == len(pairs) and set(values) == fields and values['mode'] == MODE
         and values['date'] == part['day'] and values['plan_sha256'] == part['planSha256']
         and values['manifest_sha256'] == value['manifestSha256'] and values['image'] == value['image']
         and re.fullmatch(SHA, values['claim_sha256']) and re.fullmatch(r'[0-9]+,[0-9]+', values['before'])
         and values['watchdog'] == 'social-posts-wd-' + attempt.split('-', 1)[1]
         and values['credential_deadline'] == until and day < dt.datetime.fromtimestamp(now, dt.timezone.utc).date()
         and values['artifact'] == f"reddit-oauth-import-{day:%Y%m%d}-{part['key'][:12]}-{attempt.split('-', 1)[1]}",
         'OAuth native intent changed')


def validate_attempt(values, pairs, attempt, until, now):
    need(FROZEN_PROFILE is not None, 'OAuth profile not qualified')
    validate_with_profile(FROZEN_PROFILE, values, pairs, attempt, until, now)


def open_claim(r, path, raw, attempt_id):
    pairs = [field.split('=', 1) for field in raw.decode('ascii').strip().split(' ')[1:]]
    values = dict(pairs)
    if values.get('mode') != MODE:
        return
    value = profile(r.c)
    part = selected(value, values['import'])
    claim = r.c.public(path / 'import-claim' / 'reddit-oauth-import-claim.json')
    expected = {'schemaVersion':1,'mode':'reddit-oauth-prepared','attemptId':attempt_id,
                'manifestSha256':value['manifestSha256'],'partitionKey':part['key'],'planSha256':part['planSha256']}
    need(len(values) == len(pairs) and hashlib.sha256(claim).hexdigest() == values['claim_sha256']
         and decode(claim.decode()) == expected, 'OAuth claim changed')
    need(r.c.public(JOURNALS / ('dataset-' + value['manifest']['datasetSha256'] + '.manifest-pin')) ==
         (value['manifestSha256'] + '\n').encode()
         and r.c.public(JOURNALS / (part['key'] + '.native-claim')) ==
         f"id={attempt_id} plan_sha256={part['planSha256']} manifest_sha256={value['manifestSha256']}\n".encode(),
         'OAuth partition consumed or claimed by another attempt')
    collector = r.expected['guard']['collector_oid']
    need(type(collector) is int and 0 < collector <= 4294967295
         and re.fullmatch(r'[0-9]{8}T[0-9]{6}Z-' + UUID, attempt_id), 'OAuth writer identity changed')
    scope = value['manifest']['scope']
    ids = ','.join("'reddit:" + item + "'" for item in part['selectedIds'])
    condition = ("EXISTS(SELECT 1 FROM social_monitor_oauth_receipt.admissions a "
        "JOIN social_monitor_oauth_receipt.active_writer w ON w.writer_oid=a.writer_oid "
        f"WHERE a.attempt_id='{attempt_id}' AND w.attempt_id=a.attempt_id AND a.writer_oid={collector} "
        f"AND a.manifest_sha256='{value['manifestSha256']}' AND a.partition_key='{part['key']}' "
        f"AND a.plan_sha256='{part['planSha256']}' AND a.tenant_id='{scope['tenantId']}'::uuid "
        f"AND a.workspace_id='{scope['workspaceId']}'::uuid AND a.interest_id='{scope['interestId']}'::uuid "
        f"AND a.binding_id='{scope['sourceBindingId']}'::uuid AND a.day='{part['day']}'::date "
        f"AND a.selected_ids=ARRAY[{ids}]::text[] AND NOT EXISTS(SELECT 1 FROM "
        "social_monitor_oauth_receipt.commits c WHERE c.attempt_id=a.attempt_id))")
    sql = "BEGIN READ ONLY; SELECT CASE WHEN " + condition + " THEN 'registered' ELSE 'refused' END; COMMIT;"
    need(r.peer(sql) == 'registered', 'OAuth database admission changed')
    r._reddit_oauth_claim_guard = ("IF NOT " + condition +
        " THEN RAISE EXCEPTION 'OAuth database admission changed before LOGIN'; END IF;")
