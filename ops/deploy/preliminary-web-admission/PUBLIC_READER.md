# Ordinary public preliminary reads

`public_reader_admission.py` adds only GET `/preliminary-publication-days` and
GET `/preliminary-publications/<canonical-lowercase-UUID>`. UUID version1–8 and
variant8/9/a/b match backend canonical shape. No `/api/` aliases or write methods
are added. The existing public `/reader-summaries` proxy is cloned, preserving its
ordinary PUBLIC Bearer, incoming scope headers, upstream, forwarding and cache
behavior. Admin configuration is unchanged. Query strings reach the same API.
Backend durable reader/interest authorization remains responsible for access.

After review, capture the current post579 config whole-file SHA and device/inode
metadata and use fresh reviewed code/private output:

```sh
env -i PATH=/usr/sbin:/usr/bin:/sbin:/bin \
  /opt/social-monitor-release-python/bin/python3 -I -B /root/<code>/public_reader_admission.py \
  --expected-sha256 <current-whole-file-sha256> \
  --expected-device <device> --expected-inode <inode> \
  --output /root/<owned-maintenance>/public-reader-result
```

The helper uses the existing release flock, exact preimage and named FD custody.
It preserves inodes and backs up originals privately. If the existing entrypoint
has an exact nginx-config SHA guard, only that comparison changes; Basic source,
active credentials and Basic guard remain untouched. Actual `nginx -t` validates
before one normal nginx reload. Validation failure restores originals before any
reload. A reload timeout/nonzero retains candidates and intent for read-only
reconciliation, with no retry, credential reset or frontend recreation. Success
still awaits ordinary-origin GET/UI verification.

Opt-in isolated actual nginx tests verify both GETs, full query preservation,
PUBLIC identity/scope, upstream no-store, malformed/version/variant/uppercase UUID
rejection, no POST/HEAD/OPTIONS or `/api/` expansion, and unchanged admin/readers.
These synthetic fixtures do not prove production user access or publication.
