# Preliminary summary publication handoff

This archive transfers the previous unfinished local work for #826 and the seven prepared daily drafts for 26 November–2 December 2026. It is a handoff for review, not a release or a claim that publication has been completed.

The drafts are preliminary, have incomplete source coverage, and must not be represented as Jev-generated output. Their index records 59 included items and 22 unconfirmed items excluded. The drafts and their public source links are available to anyone who can access this repository.

The archive contains a patch for 12 tracked files, 86 previously untracked files, the seven drafts and their index. It is based on commit `3d80474c23d70125cb00d3507c4713b31e5bc6fd`. `MANIFEST.json` lists the files and their SHA-256 hashes. One intentionally invalid test URL's userinfo was replaced with synthetic `user:pass` placeholders in the archive; the original local worktree was not modified.

To restore, use a fresh isolated checkout of the base commit. Extract the archive into a separate directory, verify the manifest, run `git apply --check` on `wip/tracked.patch`, and apply it only if the check succeeds. Copy the files under `wip/untracked/` to their corresponding repository paths after checking for conflicts. Review all changes before use.

The archive deliberately omits private review snapshots, actual production feed/source/binding identifiers, environment files, credentials and caches. An implementer still needs authorized access to current scoped source references, source versions and review evidence; those cannot be inferred from the drafts. Respect the publication requirements in #826 and release/rollback requirements in #831, including any current execution pause and approval restrictions. Do not deploy or publish merely because this archive exists.

Archive SHA-256: `4a8684667e033c3a20691670cc1d749519ab15a0ebb6beaf3447a7adf9a0cebb`.
