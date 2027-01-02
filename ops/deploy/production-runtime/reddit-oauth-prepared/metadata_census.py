"""Compare authenticated coherent catalog snapshots; never grants or installs authority.

The caller must acquire both snapshots through a pinned, authenticated native
connection, under the host lock. This is not a production admission path.
"""
import copy
import datetime
import hashlib
import json
from pathlib import Path

# Pins derive from the exact migration in separate disposable clusters; a pin
# is catalog evidence only, not qualification of admission or installation.
RECEIPT_INVENTORY = {
    17: '1e634f663923c78a9ff78618fb17667b7041954d16214bda11bd67ff4c3609b8',
    18: '9a470c93e6c10636cbc9ccc6dc9e64a56b8a3e36415033ed5da0d84ca6da563d',
}
OWNER = 'social_monitor_oauth_receipt_owner'
SCHEMA = 'social_monitor_oauth_receipt'
CENSUS_SQL_SHA256 = 'a4013cad3fb75453658c6cd8543c3b52271cf410d4cc4829412e498531379575'
MIGRATION_SHA256 = 'e82befd49144701648a25a28a19d98cbb63588308bed55cd3cbb70185d272111'
Q_QUERY_SHA256 = 'ddbc5994bcd639f7639e10821dddc819972a0a516ef79c8e1d41080300efa602'



def compose_coherent_query(q_bytes, census_bytes):
    """Add the census to the exact native Q SELECT, in the same transaction.

    The native custody/peer boundary must independently pin and authenticate the
    returned bytes and validate its terminal. This function does not do so.
    """
    _need(type(q_bytes) is bytes and hashlib.sha256(q_bytes).hexdigest() == Q_QUERY_SHA256,
          'native coherent query changed')
    _need(type(census_bytes) is bytes and hashlib.sha256(census_bytes).hexdigest() == CENSUS_SQL_SHA256,
          'census query changed')
    q = q_bytes.decode('utf8')
    census = census_bytes.decode('utf8')
    start = "SELECT jsonb_build_object(\n"
    end = ")::text;\nCOMMIT;\n"
    _need(census.count(start) == 1 and census.endswith(end), 'census shape changed')
    expression = census[census.index(start) + len('SELECT '):-len('::text;\nCOMMIT;\n')]
    anchor = "SELECT jsonb_build_object('version',1,'scope','Q_FIXED_COHERENT_READONLY_METADATA_V1','not_admission',true,\n"
    _need(q.count(anchor) == 1, 'native query anchor changed')
    return q.replace(anchor, anchor + "'receipt_census',(" + expression + "),\n", 1).encode('utf8')


def _need(condition, message):
    if not condition:
        raise ValueError(message)


def _digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, separators=(',', ':'), ensure_ascii=False).encode()).hexdigest()


def _indexed(rows, key):
    _need(type(rows) is list and all(type(row) is dict and type(row.get(key)) is int for row in rows), 'invalid catalog rows')
    result = {row[key]: row for row in rows}
    _need(len(result) == len(rows), 'duplicate catalog oid')
    return result



def verify_unmigrated_census(before, after, *, expected_baseline_sha256, expected_identity, collector_binding):
    """Prove an interrupted installer left the complete catalog unchanged.

    The only permitted difference is the native peer-proven closed collector's
    expiry, which normal watchdog cleanup may update while LOGIN remains off.
    """
    _need(type(before) is dict and type(after) is dict and
          _digest(before) == expected_baseline_sha256 and before.get('receipt') is None and
          after.get('receipt') is None, 'unmigrated baseline changed')
    keys = ('version', 'server_major', 'database', 'database_oid', 'system_identifier', 'session_user')
    _need(type(expected_identity) is dict and all(before.get(k) == after.get(k) == expected_identity.get(k)
          for k in keys) and set(expected_identity) == set(keys), 'cluster identity changed')
    _need(type(collector_binding) is dict and set(collector_binding) == {'oid', 'valid_until', 'observed_epoch'}
          and type(collector_binding['oid']) is int and type(collector_binding['valid_until']) is str
          and type(collector_binding['observed_epoch']) is int, 'collector closure binding required')
    oid = collector_binding['oid']
    old, current = _indexed(before.get('roles'), 'oid'), _indexed(after.get('roles'), 'oid')
    _need(oid in old and oid in current and old[oid]['name'] == current[oid]['name'] == 'social_monitor_collection_v2'
          and old[oid]['login'] is False and current[oid]['login'] is False
          and current[oid]['valid_until'] == collector_binding['valid_until'], 'collector closure changed')
    try:
        expiry = datetime.datetime.fromisoformat(collector_binding['valid_until'])
        _need(expiry.tzinfo is not None and expiry.timestamp() <= collector_binding['observed_epoch'],
              'collector expiry not closed')
    except (ValueError, OverflowError, OSError):
        raise ValueError('collector expiry not closed') from None
    normalized = copy.deepcopy(before)
    role = next(row for row in normalized['roles'] if row['oid'] == oid)
    role['valid_until'] = collector_binding['valid_until']
    _need(_digest(normalized) == _digest(after), 'unmigrated catalog changed')
    return True


def verify_receipt_census(before, after, *, expected_baseline_sha256, expected_identity, collector_binding=None):
    """Check exact permitted additions, retaining all pre-existing catalog evidence.

    expected_baseline_sha256 and expected_identity must come from the native
    authenticated, locked custody boundary, not from the candidate snapshot.
    The return is evidence only; admission and PG18 remain unimplemented.
    """
    _need(hashlib.sha256(Path(__file__).with_name('receipt-candidate.sql').read_bytes()).hexdigest() == MIGRATION_SHA256,
          'receipt migration bytes changed')
    _need(type(expected_baseline_sha256) is str and len(expected_baseline_sha256) == 64 and
          _digest(before) == expected_baseline_sha256, 'baseline digest changed')
    keys = {'version','server_major','database','database_oid','system_identifier','session_user',
            'roles','memberships','definers','triggers','receipt'}
    _need(type(before) is dict and type(after) is dict and set(before) == keys and set(after) == keys, 'census schema')
    identity = {k: after[k] for k in ('version','server_major','database','database_oid','system_identifier','session_user')}
    _need(identity == expected_identity and all(before[k] == v for k, v in identity.items()), 'cluster identity changed')
    _need(after['server_major'] in RECEIPT_INVENTORY and before['receipt'] is None and
          _digest(after['receipt']) == RECEIPT_INVENTORY[after['server_major']], 'receipt inventory not qualified')
    old_roles, roles = _indexed(before['roles'], 'oid'), _indexed(after['roles'], 'oid')
    if collector_binding is not None:
        _need(type(collector_binding) is dict and set(collector_binding) == {'oid', 'valid_until', 'observed_epoch'} and
              type(collector_binding['oid']) is int and type(collector_binding['valid_until']) is str and
              type(collector_binding['observed_epoch']) is int, 'collector closure binding required')
        oid = collector_binding['oid']
        _need(oid in old_roles and oid in roles and old_roles[oid]['name'] == 'social_monitor_collection_v2' and
              old_roles[oid]['login'] is False and roles[oid]['login'] is False and
              roles[oid]['valid_until'] == collector_binding['valid_until'], 'collector closure changed')
        try:
            expiry = datetime.datetime.fromisoformat(collector_binding['valid_until'])
            _need(expiry.tzinfo is not None and expiry.timestamp() <= collector_binding['observed_epoch'],
                  'collector expiry not closed')
        except (ValueError, OverflowError, OSError):
            raise ValueError('collector expiry not closed') from None
        old_roles = dict(old_roles)
        old_roles[oid] = {**old_roles[oid], 'valid_until': collector_binding['valid_until']}
    _need(all(k in roles and _digest(roles[k]) == _digest(v) for k, v in old_roles.items()), 'old role changed')
    extra = set(roles) - set(old_roles)
    _need(len(extra) == 1, 'unexpected role inventory')
    owner_oid = extra.pop()
    _need(roles[owner_oid] == {'oid': owner_oid, 'name': OWNER, 'login': False, 'super': False,
          'createdb': False, 'createrole': False, 'inherit': False, 'replication': False,
          'bypassrls': False, 'config_present': False, 'connection_limit': -1, 'valid_until': None}, 'receipt owner changed')
    _need(_digest(before['memberships']) == _digest(after['memberships']), 'role graph changed')
    _need(all(owner_oid not in row[:3] for row in after['memberships']), 'receipt role membership')
    old_defs, defs = _indexed(before['definers'], 'oid'), _indexed(after['definers'], 'oid')
    for oid, old in old_defs.items():
        current = defs.get(oid)
        _need(type(current) is dict and _digest({k:v for k,v in current.items() if k != 'callable_by'}) ==
              _digest({k:v for k,v in old.items() if k != 'callable_by'}), 'existing definer changed')
        public = any(a[1] == 0 and a[2] == 'EXECUTE' for a in old['acl'])
        _need(current['callable_by'] == sorted(old['callable_by'] + ([owner_oid] if public else [])),
              'existing definer caller graph changed')
    added = [defs[k] for k in set(defs) - set(old_defs)]
    _need(len(added) == 2 and {r['name'] for r in added} == {'capture','finish'} and
          all(r['schema'] == SCHEMA and r['owner'] == owner_oid for r in added), 'receipt definers changed')
    capture_oid = next(r['oid'] for r in added if r['name'] == 'capture')
    old_triggers, triggers = _indexed(before['triggers'], 'oid'), _indexed(after['triggers'], 'oid')
    _need(all(k in triggers and _digest(triggers[k]) == _digest(v) for k,v in old_triggers.items()), 'existing trigger changed')
    new_triggers = [triggers[k] for k in set(triggers) - set(old_triggers)]
    _need(len(new_triggers) == 3 and {r['table'] for r in new_triggers} ==
          {'source_items','feed_items','feed_signal_baseline_samples'}, 'receipt trigger inventory')
    for row in new_triggers:
        _need(row['schema'] == 'public' and row['name'] == 'social_monitor_oauth_effect' and
              row['function'] == capture_oid and row['enabled'] == 'A' and row['type'] == 29 and
              row['args'] == '' and row['when'] is None and row['constraint'] == 0 and
              row['parent'] == 0 and row['columns'] == '', 'receipt trigger changed')
    return {'status':'CATALOG_EVIDENCE_ONLY','baseline_sha256':expected_baseline_sha256,
            'after_sha256':_digest(after),'owner_oid':owner_oid,'capture_oid':capture_oid}


def project_q_metadata(source, owner, before, after, *, expected_baseline_sha256, expected_identity, collector_binding=None):
    """Derive only the receipt additions to independently verified Q expectations.

    Native admission still must authenticate the merged capture, compare both
    resulting images exactly, and run the original guard and effective checks.
    """
    evidence = verify_receipt_census(before, after, expected_baseline_sha256=expected_baseline_sha256,
                                     expected_identity=expected_identity, collector_binding=collector_binding)
    oid = evidence['owner_oid']
    source, owner = copy.deepcopy(source), copy.deepcopy(owner)
    role_ids = set(_indexed(before['roles'], 'oid'))
    _need(set(_indexed(source['roles'], 'oid')) == role_ids and
          set(_indexed(owner['reach'], 'oid')) == role_ids and
          set(_indexed(owner['function']['execute_routes'], 'oid')) == role_ids,
          'Q baseline role census changed')
    source['roles'].append({'oid':oid,'name':OWNER,'login':False,'superuser':False,'create_db':False,
        'create_role':False,'inherit':False,'replication':False,'bypass_rls':False,'config_present':False})
    source['roles'].sort(key=lambda row: row['oid'])
    for function in source['functions']:
        if any(a['grantee'] == 0 and a['privilege'] == 'EXECUTE' for a in function['acl']):
            _need(oid not in function['callable_by'], 'Q source caller collision')
            function['callable_by'].append(oid)
            function['callable_by'].sort()
    owner['reach'].append({'oid':oid,'name':OWNER,'super':False,'create_role':False,'create_db':False,
                           'replication':False,'bypass_rls':False,'member':False,'usage':False,'set':False})
    owner['reach'].sort(key=lambda row: row['oid'])
    owner['function']['execute_routes'].append({'oid':oid,'super':False,'old_usage':False,
                                                'limited_usage':False,'terminal_usage':False})
    owner['function']['execute_routes'].sort(key=lambda row: row['oid'])
    if any(a['grantee'] == 0 and a['privilege'] == 'EXECUTE' for a in owner['function']['acl']):
        _need(oid not in owner['function']['callers'], 'Q owner caller collision')
        owner['function']['callers'].append(oid)
        owner['function']['callers'].sort()
    triggers = [row for row in after['triggers'] if row['function'] == evidence['capture_oid']]
    for name in ('source_items', 'feed_items'):
        rows = [row for row in owner['tables'] if row['name'] == name]
        matches = [row for row in triggers if row['schema'] == 'public' and row['table'] == name]
        _need(len(rows) == 1 and len(matches) == 1, 'Q receipt trigger identity')
        item = matches[0]
        _need(all(t['oid'] != item['oid'] for t in rows[0]['triggers']), 'Q trigger collision')
        rows[0]['triggers'].append({key:item[key] for key in ('oid','name','enabled','function','definition')})
        rows[0]['triggers'].sort(key=lambda row: row['oid'])
    return source, owner, evidence


def catalog_preopen_cas(census_bytes, authenticated_snapshot):
    """Produce catalog locks and a pre-LOGIN CAS for the native transaction.

    Caller must obtain authenticated_snapshot from q_owned(merged Q capture),
    verify it against the trusted baseline first, and insert both returned SQL
    fragments into the existing bounded native transaction. No role is opened
    by this helper. Locks remain held until the native transaction ends.
    """
    _need(type(census_bytes) is bytes and hashlib.sha256(census_bytes).hexdigest() == CENSUS_SQL_SHA256,
          'census query changed')
    _need(type(authenticated_snapshot) is dict and authenticated_snapshot.get('version') == 1,
          'authenticated snapshot required')
    text = census_bytes.decode('utf8')
    start, end = 'SELECT jsonb_build_object(\n', ')::text;\nCOMMIT;\n'
    _need(text.count(start) == 1 and text.endswith(end), 'census shape changed')
    expression = text[text.index(start) + len('SELECT '):-len('::text;\nCOMMIT;\n')]
    payload = json.dumps(authenticated_snapshot, sort_keys=True, separators=(',', ':'),
                         ensure_ascii=False, allow_nan=False).encode().hex()
    _need(len(payload) <= 32 * 1024 * 1024, 'catalog evidence too large')
    locks = ('SET LOCAL search_path = pg_catalog; LOCK TABLE pg_catalog.pg_authid, pg_catalog.pg_auth_members, pg_catalog.pg_proc, '
             'pg_catalog.pg_class, pg_catalog.pg_namespace, pg_catalog.pg_attribute, '
             'pg_catalog.pg_attrdef, pg_catalog.pg_constraint, pg_catalog.pg_policy, '
             'pg_catalog.pg_trigger, pg_catalog.pg_index, pg_catalog.pg_rewrite, '
             'pg_catalog.pg_type, pg_catalog.pg_language, pg_catalog.pg_database '
             'IN SHARE ROW EXCLUSIVE MODE;')
    guard = ('IF (' + expression + ") IS DISTINCT FROM convert_from(decode('" + payload +
             "','hex'),'UTF8')::jsonb THEN RAISE EXCEPTION 'receipt catalog changed before LOGIN'; END IF;")
    return locks, guard
