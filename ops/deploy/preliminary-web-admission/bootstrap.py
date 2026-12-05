"""Retarget exact retained bootstrap digest comparisons; preserve all other bytes."""
import re
from admission import ACTIVE_BASIC_FILE, require

BASIC_SOURCE = '/run/secrets/admin.htpasswd'
BASIC_ACTIVE = ACTIVE_BASIC_FILE
CONFIG_ACTIVE = '/etc/nginx/conf.d/default.conf'


def logical_records(text):
    start = offset = 0
    pending = ''
    for line in text.splitlines(keepends=True):
        offset += len(line)
        pending += line
        if line.rstrip('\r\n').endswith('\\'):
            continue
        yield start, offset, pending.replace('\\\n', ' ')
        start, pending = offset, ''
    require(not pending, 'bootstrap-incomplete-continuation')


def checksum_operand(body, reference):
    operand = re.escape(reference)
    quoted = '(?:"' + operand + '"|\'' + operand + '\'|' + operand + ')'
    return re.search(r'^\s*test\s+"\$\(\s*(?:/usr/bin/)?sha256sum\s+(?:--\s+)?' + quoted + r'(?=\s*(?:[|);]|$))', body) is not None


def retarget(original, basic_before, basic_after, config_before, config_after):
    text = original.decode('utf-8')
    records = list(logical_records(text))
    installs = [body for _, _, body in records if not body.lstrip().startswith('#')
                and re.search(r'(^|\s)(?:/usr/bin/)?install\s', body)
                and BASIC_SOURCE in body and BASIC_ACTIVE in body]
    require(len(installs) == 1, 'bootstrap-existing-basic-install')
    require(any('stat ' in body and BASIC_ACTIVE in body and 'test ' in body
                for _, _, body in records if not body.lstrip().startswith('#')), 'bootstrap-existing-basic-stat')
    replacements = []
    for reference, before, after, required in ((BASIC_SOURCE, basic_before, basic_after, True),
                                              (CONFIG_ACTIVE, config_before, config_after, False)):
        guards = [(a, b, body) for a, b, body in records if not body.lstrip().startswith('#')
                  and checksum_operand(body, reference)]
        require(len(guards) == 1 if required else len(guards) <= 1, 'bootstrap-digest-guard-count')
        for a, b, body in guards:
            require('test ' in body and ' = ' in body, 'bootstrap-digest-comparison')
            literals = re.findall(r'(?<![0-9a-f])[0-9a-f]{64}(?![0-9a-f])', body)
            require(literals == [before] and text[a:b].count(before) == 1, 'bootstrap-digest-guard-pin')
            replacements.append((a, b, before, after))
    for a, b, before, after in sorted(replacements, reverse=True):
        text = text[:a] + text[a:b].replace(before, after, 1) + text[b:]
    return text.encode('utf-8')
