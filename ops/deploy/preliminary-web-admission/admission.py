"""Narrow same-origin admission; private nginx bytes stay inside the operator."""
import re

ADMIN = "admin.social-monitor.app"
PUBLIC = "social-monitor.app"
MARKER = "# preliminary-web-admission-v1"
GUARD = re.compile(r'if\s*\(\$request_method\s*!~\s*"\^\(GET\|HEAD\|OPTIONS\)\$"\)\s*\{\s*return\s+405;\s*\}')
PATHS = ("/preliminary-source-references", "/preliminary-summary-previews",
         "/preliminary-publication-requests", "/preliminary-publication-requests/reconcile")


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


def policy_maps():
    # Regex entries avoid changing an existing gateway's map hash sizing.
    entries = "\n".join(f'  "~^POST:{path}$" 1;' for path in PATHS)
    return f'''{MARKER}
map "$request_method:$uri" $preliminary_route_allowed {{
  default 0;
{entries}
  "~^POST:/preliminary-publications/[0-9a-fA-F-]{{36}}/withdraw$" 1;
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
    realms = re.findall(r"^\s*auth_basic\s+([^;]+);", block, re.MULTILINE)
    require(len(realms) == 1 and realms[0].strip() != "off", "admin-basic-required")
    require(len(re.findall(r"\bauth_basic_user_file\s+[^;]+;", block)) == 1, "admin-basic-file")
    require(re.search(r'proxy_set_header\s+Authorization\s+"Bearer [^"\r\n]+";', block), "admin-existing-bearer")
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
    existing = original.splitlines()
    require(all(b":" in line and line for line in existing), "basic-existing-shape")
    names = [line.split(b":", 1)[0] for line in existing]
    require(len(names) == len(set(names)), "basic-duplicate-existing")
    require(username.encode() not in names, "basic-user-exists")
    pattern = re.escape(username.encode()) + rb":\$2[aby]\$12\$[./A-Za-z0-9]{53}\n"
    require(re.fullmatch(pattern, hashed_line), "basic-new-bcrypt-shape")
    return original + hashed_line
