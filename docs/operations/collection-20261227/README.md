# Source scheduler service fairness

On 2026-12-27 the Hia service finished native preclaim admission but deferred
because an older, runnable ticket for the separate extra-channel service owned
the global Telegram round-robin turn. That ticket could not be executed by Hia;
the other timer had to run before Hia could make progress. No writer was opened
in that deferred invocation.

The candidate changes only queue selection: a service competes against channels
it can actually execute. The extra service retains round-robin ordering across
its two channels; Hia has a separate cursor. It preserves the global native lock,
UNKNOWN gate, source-specific executor checks, deadlines and terminal evidence.
It does not provide independent database writers or isolate hung or ambiguous
attempts. The source cursor migration reads the old global cursor only if it
belongs to the service group and never rewrites old queue tickets.

`provider-service-fairness.patch` is an exact six-file pin cascade against the
specified 2026-12-27 host preimages. The verifier applies and reverses it only
in temporary paths. The builder derives an installer from the pinned previous
installer without changing its lock, verification, rollback or recovery code;
its bundle contains only exact verified candidate bytes. Neither helper contacts
the host or installs the patch.

```sh
python3 -B docs/operations/collection-20261227/verify-service-fairness-cascade.py CAPTURE_DIR
python3 -B docs/operations/collection-20261227/build-service-fairness-bundle.py CAPTURE_DIR NEW_PRIVATE_OUTPUT_DIR
SERVICE_FAIRNESS_CAPTURE=CAPTURE_DIR SERVICE_FAIRNESS_BUNDLE=NEW_PRIVATE_OUTPUT_DIR \
  python3 -B docs/operations/collection-20261227/test-service-fairness-install.py
npm run check:collector-coordination-native
```

The install tests use only synthetic target files. Before any production
installation, recheck the live preimages, prove no active writer and hold the
existing native lock, preserve a consistent queue snapshot and a current
restorable database backup, verify the full pin closure, and have a tested
rollback and interrupted-install recovery procedure. Observe subsequent natural
service invocations and their source-specific outcomes. A successful synthetic
test or timer activation alone is not evidence of collection.

On 2026-12-28 the six-file candidate was installed under the native lock after
an encrypted differential backup (`20261228-042028F_20261228-051424D`) and a
consistent SQLite queue snapshot. The installer retained six verified rollback
preimages and its committed marker; all postimage hashes and native admission
were independently checked afterwards. There were no active or UNKNOWN tickets
at that check. The first install attempt refused before mutation because its
`oneshot` systemd start job was visible to native admission; a read-only probe
identified the manager-job boundary, and the successful attempt used a simple
service once its start job cleared. The native guard was not changed.

A scheduled Hia invocation was deferred during the backup at native admission;
the exact cause of that refusal was not established. In the natural extra-service
invocation started at 04:47 UTC on 2026-12-28, the first channel,
`machinelearningresearchnews`, subsequently reported `COMPLETED_VALIDATED`,
and its selected ticket reached `COMPLETED`. The service selected an older
queued ticket; the tickets enqueued by the same invocation are not evidence of
that outcome. By 05:05 UTC the second channel, `tldrtech`, had also reported
`COMPLETED_VALIDATED` at the native layer; its selected coordinator ticket was
`PARTIAL`, not `COMPLETED`. The service exited successfully and no active or
UNKNOWN tickets remained. This does not establish full coverage for the partial
channel. The candidate still has the shared-writer and UNKNOWN limitations
above; CI and release qualification remain open.

A subsequent natural Hia service invocation started at 05:17 UTC and by
05:26 UTC had exited successfully. Its selected `hiaimediaen` ticket was
`COMPLETED`, with native status `COMPLETED_VALIDATED`; no active or UNKNOWN
coordinator tickets were present at that observation. This is a normal-cycle
observation, not a hung-source or ambiguous-writer isolation test.
