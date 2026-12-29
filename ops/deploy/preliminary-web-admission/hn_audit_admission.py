"""Upgrade either exact admitted policy preimage without changing publication behavior."""
import re
from admission import (ADMIN, PUBLIC, MARKER as NGINX_MARKER, _masked, auth_directives,
                       policy_maps, require, server_span, validate_admin_basic)
import caddy_admission as edge

PATH = '/reader-posts/hn-cohort-audit'
MARKER = '# hn-cohort-audit-admission-v1'
WRITE_PATH = edge.WRITE_PATH[:-2] + '|' + PATH + ')$'
# Exact historical public policy, not a parser fallback or a new publication policy.
LEGACY_NGINX_MAPS = r'''# preliminary-web-admission-v1
map "$request_method:$uri" $preliminary_route_allowed {
  default 0;
  "~^POST:/preliminary-source-references$" 1;
  "~^POST:/preliminary-summary-previews$" 1;
  "~^POST:/preliminary-publication-requests$" 1;
  "~^POST:/preliminary-publication-requests/reconcile$" 1;
  "~^POST:/preliminary-publications/[0-9a-fA-F-]{36}/withdraw$" 1;
}
map $http_origin $preliminary_origin_allowed {
  default 0;
  "https://admin.social-monitor.app" 1;
}
map $http_content_type $preliminary_json_allowed {
  default 0;
  "~*^application/json(?:;\s*charset=utf-8)?$" 1;
}
map "$preliminary_route_allowed:$preliminary_origin_allowed:$preliminary_json_allowed" $preliminary_post_allowed {
  default 0;
  "1:1:1" 1;
}

'''
LEGACY_CADDY_PATH = ('^(/preliminary-source-references|/preliminary-summary-previews|'
  '/preliminary-publication-requests|/preliminary-publication-requests/reconcile|'
  '/preliminary-publications/[0-9a-fA-F-]{36}/withdraw)$')
LEGACY_WRITE_PATH = LEGACY_CADDY_PATH[:-2] + '|' + PATH + ')$'
METHOD_GUARD = ('set $preliminary_method_allowed 0;\n'
  '  if ($request_method ~ "^(GET|HEAD|OPTIONS)$") { set $preliminary_method_allowed 1; }\n'
  '  if ($preliminary_post_allowed = 1) { set $preliminary_method_allowed 1; }\n'
  '  if ($preliminary_method_allowed = 0) { return 405; }')
HN_MAPS = f'''{MARKER}
map "$request_method:$request_uri" $hn_cohort_route_allowed {{
  default 0;
  "~^POST:{PATH}$" 1;
}}
map "$hn_cohort_route_allowed:$preliminary_origin_allowed:$preliminary_json_allowed" $hn_cohort_post_allowed {{
  default 0;
  "1:1:1" 1;
}}

'''

# Nginx string-map keys ignore case; this regex is deliberately case-sensitive.
# $host is Nginx's normalized hostname, without the request's optional port.
SHARED_HN_MAPS = HN_MAPS.replace(MARKER, MARKER + r'''
map $host $hn_cohort_host_allowed {
  default 0;
  "~^admin[.]social-monitor[.]app$" 1;
}''', 1).replace('$hn_cohort_route_allowed:$preliminary_origin_allowed:',
  '$hn_cohort_route_allowed:$hn_cohort_host_allowed:$preliminary_origin_allowed:', 1).replace(
  '"1:1:1" 1;', '"1:1:1:1" 1;', 1)


def shared_admin_host(block):
    declarations = auth_directives(block, 'server_name')
    require(len(declarations) == 1 and declarations[0][0] == 1, 'hn-nginx-admin-literal-hosts')
    names = declarations[0][1]
    normalized = [name.lower() for name in names]
    literal = r'[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*'
    require(ADMIN in names and PUBLIC not in normalized and len(normalized) == len(set(normalized)) and
      all(len(name) <= 253 and re.fullmatch(literal, name) for name in normalized),
      'hn-nginx-admin-literal-hosts')
    return len(names) > 1


def at_depth(text, offset, depth, token):
    structure = _masked(text)
    prefix = structure[:offset]
    return (prefix.count('{') - prefix.count('}') == depth and
            structure[offset:].startswith(token))


def nginx(original):
    text = original.decode('utf-8')
    require(MARKER not in text and PATH not in text and '$hn_cohort_' not in text,
      'hn-nginx-already-present-or-drift')
    selected = [old for old in (policy_maps(), LEGACY_NGINX_MAPS) if text.count(old) == 1]
    require(len(selected) == 1 and text.count(NGINX_MARKER) == 1, 'hn-nginx-legacy-policy')
    old = selected[0]
    offset = text.index(old) + old.index('\nmap ') + 1
    require(at_depth(text, offset, 0, 'map '), 'hn-nginx-map-context')
    # Duplicate/redefined publication map outputs are not one of the two preimages.
    for name in ('route', 'origin', 'json', 'post'):
        declarations = re.findall(r'\bmap\b[^{};]*\$preliminary_' + name + r'_allowed\s*\{', _masked(text))
        require(len(declarations) == 1, 'hn-nginx-map-symbol-collision')
    require(not re.search(r'\bset\s+\$preliminary_(?:route|origin|json|post)_allowed\b', _masked(text)),
      'hn-nginx-map-symbol-collision')
    start, end = server_span(text, ADMIN)
    block = text[start:end]
    shared = shared_admin_host(block)
    require(block.count(METHOD_GUARD) == 1, 'hn-nginx-legacy-method-guard')
    require(at_depth(block, block.index(METHOD_GUARD), 1, 'set ') and
      _masked(block).count('$preliminary_post_allowed') == 1, 'hn-nginx-guard-context')
    validate_admin_basic(text)
    if old == LEGACY_NGINX_MAPS or shared:
        # Both shared profiles keep every publication map byte for byte. The
        # isolated HN route additionally requires exact admin $host on shared sites.
        added_guard = '  if ($hn_cohort_post_allowed = 1) { set $preliminary_method_allowed 1; }\n'
        updated_guard = METHOD_GUARD.replace('  if ($preliminary_method_allowed = 0)',
                         added_guard + '  if ($preliminary_method_allowed = 0)', 1)
        updated = block.replace(METHOD_GUARD, updated_guard, 1)
        return (text[:start] + updated + text[end:]).replace(
          old, old + (SHARED_HN_MAPS if shared else HN_MAPS), 1).encode()
    new = old.replace(NGINX_MARKER, NGINX_MARKER + '\n' + MARKER, 1).replace(
      '  default 0;', '  "~^POST:' + PATH + '$" 1;\n  default 0;', 1)
    return text.replace(old, new, 1).encode()


def caddy_with_path(original):
    text = original.decode('utf-8')
    require(MARKER not in text and PATH not in text and text.count(edge.MARKER) == 1,
      'hn-caddy-already-present-or-drift')
    start, end = edge.admin_site_span(text)
    block = text[start:end]
    matches = list(re.finditer(r'(?m)^([ \t]*)' + re.escape(edge.MARKER) + r'$', block))
    require(len(matches) == 1, 'hn-caddy-legacy-marker')
    indent = matches[0].group(1)
    selected = []
    for path in (edge.WRITE_PATH, LEGACY_CADDY_PATH):
        old = '\n'.join(indent + line for line in (
          edge.MARKER, '@non_read {', '  not method GET HEAD OPTIONS', '  not {', '    method POST',
          f'    path_regexp preliminary_write `{path}`', f'    header Origin https://{ADMIN}',
          f'    header_regexp preliminary_json Content-Type `{edge.JSON_HEADER}`', '  }', '}'))
        if block.count(old) == 1:
            selected.append((old, path))
    require(len(selected) == 1 and _masked(block).count('@non_read') == 2,
      'hn-caddy-legacy-closed-policy')
    old, path = selected[0]
    require(at_depth(block, block.index(old) + old.index('@non_read'), 1, '@non_read'),
      'hn-caddy-matcher-context')
    new_path = path[:-2] + '|' + PATH + ')$'
    new = old.replace(edge.MARKER, edge.MARKER + '\n' + indent + MARKER, 1).replace(
      '`' + path + '`', '`' + new_path + '`', 1)
    return (text[:start] + block.replace(old, new, 1) + text[end:]).encode(), new_path


def caddy(original):
    return caddy_with_path(original)[0]
