"""Narrow same-origin admission; private nginx bytes stay inside the operator."""
import re

ADMIN = "admin.social-monitor.app"
PUBLIC = "social-monitor.app"
MARKER = "# preliminary-web-admission-v1"
GUARD = re.compile(r'if\s*\(\$request_method\s*!~\s*"\^\(GET\|HEAD\|OPTIONS\)\$"\)\s*\{\s*return\s+405;\s*\}')
PATHS = ("/preliminary-source-references", "/preliminary-summary-previews",
         "/preliminary-publication-requests", "/preliminary-publication-requests/reconcile")
ACTIVE_BASIC_FILE = '/etc/nginx/auth/admin.htpasswd'
WRITE_UUID = r'[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}'
WITHDRAW_PATH = '/preliminary-publications/' + WRITE_UUID + '/withdraw'


class Refusal(Exception):
    """Stable error code; never contains private input."""


def require(condition, code):
    if not condition:
        raise Refusal(code)


def _masked(text):
    result = list(text)
    quote = None
    comment = escaped = False
    for i, char in enumerate(text):
        if comment:
            if char == "\n":
                comment = False
            else:
                result[i] = " "
        elif escaped:
            result[i] = " "
            escaped = False
        elif char == "\\":
            result[i] = " "
            escaped = True
        elif quote:
            result[i] = " "
            if char == quote:
                quote = None
        elif char in "\"'":
            result[i] = " "
            quote = char
        elif char == "#":
            result[i] = " "
            comment = True
    require(quote is None and not escaped, "nginx-lexical-shape")
    return "".join(result)


def server_span(text, hostname):
    masked = _masked(text)
    spans = []
    for match in re.finditer(r"\bserver\s*\{", masked):
        start, end, level = match.start(), match.end(), 1
        while level and end < len(masked):
            level += (masked[end] == "{") - (masked[end] == "}")
            end += 1
        require(level == 0, "nginx-unbalanced-block")
        names = re.findall(r"\bserver_name\s+([^;]+);", masked[start:end])
        if any(hostname in line.split() for line in names):
            spans.append((start, end))
    require(len(spans) == 1, "nginx-server-count")
    return spans[0]


def nginx_arguments(text):
    """Recognize scalar arguments of the selected auth directives only."""
    result, token, quote = [], [], None
    started = comment = escaped = False
    for char in text:
        if comment:
            if char == '\n':comment = False
        elif escaped:
            require(char in '\\"\'tnr', 'nginx-auth-argument-escape')
            token.append({'t': '\t', 'n': '\n', 'r': '\r'}.get(char, char));escaped = False
        elif char == '\\':escaped = True;started = True
        elif quote:
            if char == quote:quote = None
            else:token.append(char)
        elif char in '\"\'':quote = char;started = True
        elif char == '#':comment = True
        elif char.isspace():
            if started:result.append(''.join(token));token = [];started = False
        else:token.append(char);started = True
    require(not quote and not escaped, 'nginx-auth-argument-shape')
    if started:result.append(''.join(token))
    return result


def auth_directives(block, name, depth=None):
    structure = _masked(block)
    found = []
    for match in re.finditer(r'\b' + re.escape(name) + r'\b', structure):
        prefix = structure[:match.start()]
        if prefix.rstrip() and prefix.rstrip()[-1] not in '{};':continue
        level = prefix.count('{') - prefix.count('}')
        if depth is not None and level != depth:continue
        end = structure.find(';', match.end())
        require(end >= 0 and not any(c in structure[match.end():end] for c in '{}'), 'nginx-auth-directive-shape')
        found.append((level, nginx_arguments(block[match.end():end])))
    return found


def require_literal_bearer(block, code='admin-existing-bearer'):
    headers = auth_directives(block, 'proxy_set_header')
    require(all(level == 1 and args and '$' not in args[0] for level, args in headers), code + '-context')
    bearer = [args for _, args in headers if args[0].lower() == 'authorization']
    require(len(bearer) == 1 and len(bearer[0]) == 2 and re.fullmatch(r'Bearer [^\r\n$]+', bearer[0][1]), code)


def policy_maps():
    # Regex entries avoid changing an existing gateway's map hash sizing.
    entries = "\n".join(f'  "~^POST:{path}([?].*)?$" 1;' for path in PATHS)
    return f'''{MARKER}
map "$request_method:$request_uri" $preliminary_route_allowed {{
  default 0;
{entries}
  "~^POST:{WITHDRAW_PATH}([?].*)?$" 1;
}}
map $http_origin $preliminary_origin_allowed {{
  default 0;
  "https://{ADMIN}" 1;
}}
map $http_content_type $preliminary_json_allowed {{
  default 0;
  "~*^application/json(?:;\\s*charset=utf-8)?$" 1;
}}
map "$preliminary_route_allowed:$preliminary_origin_allowed:$preliminary_json_allowed" $preliminary_post_allowed {{
  default 0;
  "1:1:1" 1;
}}

'''


def validate_admin_basic(original):
    text = original.decode() if isinstance(original, bytes) else original
    start, end = server_span(text, ADMIN);block = text[start:end];structure = _masked(block)
    locations = [m for m in re.finditer(r'\blocation\s+@admin_api\s*\{', structure)
                 if structure[:m.start()].count('{') - structure[:m.start()].count('}') == 1]
    require(len(locations) == 1, 'admin-api-location-required')
    selected = locations[0];stop, depth = selected.end(), 1
    while depth and stop < len(structure):
        depth += (structure[stop] == '{') - (structure[stop] == '}');stop += 1
    require(depth == 0, 'admin-api-location-shape');api = block[selected.start():stop]
    for directive, expected in (('auth_basic', None), ('auth_basic_user_file', ACTIVE_BASIC_FILE)):
        server = auth_directives(block, directive, 1);local = auth_directives(api, directive)
        require(len(server) == 1 and len(local) <= 1 and all(level == 1 for level, _ in local), 'admin-basic-required')
        for _, args in server + local:
            require(len(args) == 1 and '$' not in args[0] and (args[0] == expected if expected else args[0] != 'off'),
                    'basic-active-reference-changed' if expected else 'admin-basic-required')
    require_literal_bearer(api)
    require(len(auth_directives(api, 'proxy_pass', 1)) == 1, 'admin-api-proxy-required')


def method_guards(block):
    masked = _masked(block)
    matches = []
    for match in GUARD.finditer(block):
        prefix = masked[:match.start()]
        if masked[match.start():match.start() + 2] == 'if' and prefix.count('{') - prefix.count('}') == 1:
            matches.append(match)
    return matches


def transform(original):
    require(isinstance(original, bytes), "nginx-input-type")
    text = original.decode("utf-8")
    require(MARKER not in text and "$preliminary_" not in text, "already-admitted")
    public_start, public_end = server_span(text, PUBLIC)
    start, end = server_span(text, ADMIN)
    require(public_end <= start or end <= public_start, "nginx-server-overlap")
    block = text[start:end]
    guards = method_guards(block)
    require(len(guards) == 1, "admin-method-guard")
    require(len(method_guards(text[public_start:public_end])) == 1, "public-method-guard")
    validate_admin_basic(text)
    guard = '''set $preliminary_method_allowed 0;
  if ($request_method ~ "^(GET|HEAD|OPTIONS)$") { set $preliminary_method_allowed 1; }
  if ($preliminary_post_allowed = 1) { set $preliminary_method_allowed 1; }
  if ($preliminary_method_allowed = 0) { return 405; }'''
    selected = guards[0]
    updated = block[:selected.start()] + guard + block[selected.end():]
    return (policy_maps() + text[:start] + updated + text[end:]).encode("utf-8")


def append_basic(original, username, hashed_line):
    require(re.fullmatch(r"[a-z][a-z0-9_-]{7,63}", username), "basic-username-shape")
    require(not original or original.endswith(b"\n"), "basic-missing-newline")
    existing = [line for line in original.splitlines() if line and not line.startswith(b'#')]
    require(all(b":" in line for line in existing), "basic-existing-shape")
    names = [line.split(b":", 1)[0] for line in existing]
    require(len(names) == len(set(names)), "basic-duplicate-existing")
    require(username.encode() not in names, "basic-user-exists")
    pattern = re.escape(username.encode()) + rb":\$2[aby]\$12\$[./A-Za-z0-9]{53}\n"
    require(re.fullmatch(pattern, hashed_line), "basic-new-bcrypt-shape")
    return original + hashed_line
