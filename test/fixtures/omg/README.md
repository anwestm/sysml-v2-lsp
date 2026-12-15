# OMG SysML v2 release models

The example, training and validation models of the OMG SysML v2 release, used to check the
language server against models the specification's pilot implementation accepts
(`test/conformance/`).

- Source: [Systems-Modeling/SysML-v2-Release](https://github.com/Systems-Modeling/SysML-v2-Release),
  tag `2026-04` (commit `9baca5908ca28b53da085de69336fde48420ea8f`), the release whose standard library is closest to the
  bundled `sysml.library`.
- Copied unchanged: `sysml/src/examples`, `sysml/src/training` and `sysml/src/validation` to `sysml/`,
  and `kerml/src/examples` to `kerml/`. Only `.sysml` and `.kerml` files.
- License: Eclipse Public License 2.0 (`LICENSE`, from the release).

To move to a newer release, replace these folders with the release's and run
`npm run conformance:update` to record what the server then does with them.
