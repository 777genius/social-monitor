"""Prepare a fixed current-slot image pin cascade without touching a host."""
import hashlib
import re

OLD_IMAGE = '1ff8c31914dcedb0d01b24355fecf5f73b9755fb9970994151470084c29d2a34'
PREIMAGES = {
    'router': ('/usr/local/sbin/social-monitor-posts-once', 0o755, '52877564ae27b32a253f842e6afc7d70c13e70740f06f09ee69550bb7eb73b1b'),
    'policy': ('/usr/local/sbin/social-monitor-posts-provider-policy.sh', 0o755, '0bdcf96acec5c7b3e4eb13cdcc16114e983a8abb03f1897b86fb649a4f24bf43'),
    'admission': ('/usr/local/lib/social-monitor/current-source-guard/current_profile_admission.py', 0o600, 'e1d54a3fef9e1c0841a70488102bd55a0ff34ee63468b848d42b5c52385805ee'),
    'bootstrap': ('/usr/local/lib/social-monitor/current-source-guard/current-slot-collection-bootstrap.sh', 0o644, '79b196d65988639c8ff4673a0723bd1a47dd13e0af46129add81dcc78526c563'),
    'physical': ('/usr/local/lib/social-monitor/current-source-guard/physical_operator_epoch.py', 0o644, 'a4f2e94c7d1a6d6ba23de341b0dab8af0330ee318652ecb5daad1726508cde79'),
    'stage': ('/usr/local/sbin/social-monitor-posts-current-authority-stage', 0o755, '80b0c3406aff17c160cba1a0ebf5ae37daa07ed3397775ccbc6110208818804e'),
}


def digest(data):
    return hashlib.sha256(data).hexdigest()


def replace_once(data, old, new):
    old, new = old.encode('ascii'), new.encode('ascii')
    if data.count(old) != 1:
        raise ValueError('current-slot pin anchor changed')
    return data.replace(old, new, 1)


def render(before, image):
    if set(before) != set(PREIMAGES) or any(digest(before[k]) != v[2] for k, v in PREIMAGES.items()):
        raise ValueError('current-slot source preimage changed')
    if not re.fullmatch(r'[0-9a-f]{64}', image) or image == OLD_IMAGE:
        raise ValueError('invalid candidate image')
    after = {'policy': before['policy']}
    for name in ('bootstrap', 'admission', 'router'):
        after[name] = replace_once(before[name], OLD_IMAGE, image)
    after['router'] = replace_once(after['router'], digest(before['bootstrap']), digest(after['bootstrap']))
    after['physical'] = before['physical']
    for name in ('router', 'bootstrap', 'admission'):
        after['physical'] = replace_once(after['physical'], digest(before[name]), digest(after[name]))
    after['stage'] = before['stage']
    for name in ('physical', 'admission'):
        after['stage'] = replace_once(after['stage'], digest(before[name]), digest(after[name]))
    return after
