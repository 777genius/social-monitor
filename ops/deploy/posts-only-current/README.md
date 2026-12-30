# Current-slot collector image release

This installs only the current-slot collector image and its dependent native
source pins. Historical modes retain their existing image pins. The host policy
and the collection timer are not changed.

Before use, review the exact source commit and its complete CI, independently
verify the downloaded immutable candidate and its CI provenance, and load that
same image into the host's Docker store. The installer checks the local image ID,
architecture and source/run labels; those labels alone are not CI attestation.
The current-slot collector binary must refuse to publish an artifact for an
unknown execution outcome before this image is used.

Run the reviewed `install.py` and adjacent `prepare.py` as root on the pinned
host with the lowercase image SHA-256, source commit and CI run ID:

```sh
python3 install.py IMAGE_SHA256 SOURCE_SHA CI_RUN_ID
```

The installer verifies the fixed host sources and image identity, takes the
existing global posts lock, runs native admission before and after replacement,
keeps durable before-images and rolls back on ordinary errors or signals. It
preserves the existing file modes. It never opens a collector role.

If a process or machine interruption leaves a release without a terminal
marker, later installs refuse. After checking the host, restore the retained
before-images from the recorded directory with:

```sh
python3 install.py recover /var/lib/platform/social-monitor/collection/posts-current-slot-release-UUID
```

Recovery takes the same lock and requires the current-slot service to be idle,
the pinned collection role to be closed with no sessions, and all posts-only
containers to be absent. It refuses unrecognized live files and can be resumed.
After recovery, verify native admission and the timer before a later release.
The `installed` marker proves pin installation only; it does not establish a
successful collection or prove that separate sources are process-isolated.
