"""Upgrade only the exact previously admitted admin policy for the private HN query."""
import re
from admission import (ADMIN, MARKER as NGINX_MARKER, _masked, auth_directives,
                       policy_maps, require, server_span, validate_admin_basic)
import caddy_admission as edge

PATH = '/reader-posts/hn-cohort-audit'
MARKER = '# hn-cohort-audit-admission-v1'
WRITE_PATH = edge.WRITE_PATH[:-2] + '|' + PATH + ')$'


def nginx(original):
    text = original.decode('utf-8')
    require(MARKER not in text and PATH not in text, 'hn-nginx-already-present-or-drift')
    # Exact preimage keeps existing routes/Origin/JSON policy and all other bytes.
    old = policy_maps()
    require(text.count(old) == 1 and text.count(NGINX_MARKER) == 1, 'hn-nginx-legacy-policy')
    start, end = server_span(text, ADMIN)
    block = text[start:end]
    require(auth_directives(block, 'server_name', 1) == [(1, [ADMIN])], 'hn-nginx-exclusive-admin')
    guard = ('set $preliminary_method_allowed 0;\n'
      '  if ($request_method ~ "^(GET|HEAD|OPTIONS)$") { set $preliminary_method_allowed 1; }\n'
      '  if ($preliminary_post_allowed = 1) { set $preliminary_method_allowed 1; }\n'
      '  if ($preliminary_method_allowed = 0) { return 405; }')
    require(block.count(guard) == 1, 'hn-nginx-legacy-method-guard')
    require(_masked(block).count('$preliminary_post_allowed') == 1, 'hn-nginx-guard-context')
    validate_admin_basic(text)
    # The query carries private input in its body, never in an API alias/query URL.
    new = old.replace(NGINX_MARKER, NGINX_MARKER + '\n' + MARKER, 1).replace(
      '  default 0;', '  "~^POST:' + PATH + '$" 1;\n  default 0;', 1)
    return text.replace(old, new, 1).encode()


def caddy(original):
    text = original.decode('utf-8')
    require(MARKER not in text and PATH not in text and text.count(edge.MARKER) == 1,
      'hn-caddy-already-present-or-drift')
    start, end = edge.admin_site_span(text)
    block = text[start:end]
    # Match the whole old closed matcher, including indentation and exact regex.
    matches = list(re.finditer(r'(?m)^([ \t]*)' + re.escape(edge.MARKER) + r'$', block))
    require(len(matches) == 1, 'hn-caddy-legacy-marker')
    indent = matches[0].group(1)
    old = '\n'.join(indent + line for line in (
      edge.MARKER, '@non_read {', '  not method GET HEAD OPTIONS', '  not {', '    method POST',
      f'    path_regexp preliminary_write `{edge.WRITE_PATH}`', f'    header Origin https://{ADMIN}',
      f'    header_regexp preliminary_json Content-Type `{edge.JSON_HEADER}`', '  }', '}'))
    require(block.count(old) == 1 and _masked(block).count('@non_read') == 2,
      'hn-caddy-legacy-closed-policy')
    new = old.replace(edge.MARKER, edge.MARKER + '\n' + indent + MARKER, 1).replace(
      '`' + edge.WRITE_PATH + '`', '`' + WRITE_PATH + '`', 1)
    return (text[:start] + block.replace(old, new, 1) + text[end:]).encode()
