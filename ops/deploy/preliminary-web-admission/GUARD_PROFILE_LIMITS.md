# Qualification guard limits

These source checks qualify future input to the finite maintenance helpers. They
do not change an already installed config or authorize rerunning the credential
installer, recreating a frontend, generating another credential or replaying an
availability effect. Keep original operation results and separate live evidence.

The supported admin profile has a literal enabled Basic realm and the exact
active credential-file reference at server level, inherited or identically
overridden in `@admin_api`. That named API proxy must directly set its literal
server-owned Bearer. Commented directives, unrelated locations, variable realms
and nested header overrides cannot satisfy the check. This selected-directive
recognizer is not a general interpreter of arbitrary Nginx configurations;
unsupported complex argument escapes refuse rather than infer authentication.
Ordinary quoted realms and literal file paths are decoded and preserved.

Checksum retargeting recognizes the exact single literal operand of the retained
`test "$(sha256sum ...)"` guard, including quoted filenames or `--`. A similarly
named backup or a comment mentioning the real config is not that operand.
Credential append preserves original comments and blank-line bytes, still
requiring a newline-terminated source and a distinct new username.

New Nginx guards match the original path with an optional query string. Both
gateway layers require grouped withdrawal UUIDs with version1–8/variant8/9/a/b,
allowing hexadecimal casing at the route-family boundary. The backend's durable
authorization and lowercase canonical UUID validation remain authoritative.
Earlier installed guards could forward normalizable spellings or malformed
withdrawal IDs; this did not bypass Basic or backend authorization/ID validation.
The separately verified live canonical owner path remains distinct from these
stricter future-source checks. No new live-policy qualification is inferred here.
