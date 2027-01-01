# Collection parser dependency review

The security refresh in this change upgrades the existing `jsdom` runtime
dependency and its types, and updates the `hono` and `mysql2` overrides. The
npm lockfile is the production image input; the pnpm lockfile is also updated
for the documented developer workflow. The full CI, dependency guard and npm
audit apply to the exact release revision.

The pnpm overrides match the patched `hono` and `mysql2` versions, and pin
`protobufjs` 7.6.6 and semver 6.3.2 on its 6.x branch. The generated pnpm
lockfile passes frozen validation and the moderate audit threshold.

The npm lockfile comparison against the PR base introduces runtime packages
with MIT, MIT-0, BSD-3-Clause, CC0-1.0 and BlueOak-1.0.0 metadata. BlueOak was
already present in the base lockfile, but `lru-cache` 11.6.8 is newly included
under the jsdom CSS dependency subtrees. Its registry tarball contains
`LICENSE.md`; the image installs dependencies without removing their license
files. BlueOak's notice requirement applies when distributing the software;
release packaging must preserve that file or provide the license link. See
the [license text](https://blueoakcouncil.org/license/1.0.0),
[SPDX BlueOak record](https://spdx.org/licenses/BlueOak-1.0.0.html),
[MIT-0](https://spdx.org/licenses/MIT-0.html) and
[CC0](https://spdx.org/licenses/CC0-1.0.html). The latter is declared by the
`mdn-data` package. This inventory is not a substitute for the project's
release-wide SBOM and notice process.
