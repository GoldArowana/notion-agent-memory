# Validation

Run `npm ci --ignore-scripts` followed by `npm run check`. This suite covers type checking, formatting, the local SQLite store, synthetic Notion responses, and the stdio transport. Run the complete writer authority suite on Linux with `/usr/bin/flock`.

On Windows, the suite skips Linux writer authority tests and the POSIX signal shutdown test. It still verifies shutdown on EOF. The symlink test skips if Windows declines file symlink creation. The hardlink test runs separately.

- `npm run benchmark` measures local retrieval with synthetic records.
- `npm run pack:local` builds a tarball and writes its integrity manifest to `artifacts/`. Run it from a clean Git checkout with the complete source committed.
- `npm run test:package` builds and installs the local tarball into an isolated directory, reruns the offline tests, and checks stdio initialization and shutdown on EOF. A successful run writes a smoke receipt tied to the tested tarball SHA-256 and source commit. Dependency installation requires registry access or a populated cache.

Live validation uses a dedicated integration and test data source. Confirm a successful read-only refresh, verify several known record revisions, and compare recall before and after editing a synthetic test record. Verify writes only after configuring the test authority and explicitly enabling its permissions. Inspect the original operation UUID, request receipt, and remote page state together.
