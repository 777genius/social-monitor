# Security vendor forks

The `engine.io-client` override is deliberate. Socket.IO's transitive range can
otherwise resolve a registry copy separately from the direct local devDependency.
The `$engine.io-client` npm override references that exact direct file spec and
forces the reviewed fork into dependent paths too. The fork version uses build
metadata, preserving compatibility with the existing compatible 6.6.x range.
The vendor verification checks the pinned upstream archive, reviewed patch,
deterministic fork bytes, manifest reference and lock integrity before `npm ci`
in the pull-request, production-deploy and TypeScript configuration workflows. Its subsequent
`check:dependencies` execution remains in place.

This check detects an accidental or inconsistent vendor change; the checker,
pins and artifacts are all part of the proposed checkout, so it is not an
independent trust anchor against a malicious change to all of them. Review must
cover the checker, patches, pins and resulting dependency graph together.
The two backend Dockerfiles also have a digest-pinned Python verification stage,
linked into the app stage before npm installation. This adds no Python to the
final image. The stage was exercised offline; complete runtime image build and
release evidence remain separate checks. Other entrypoints require review.
