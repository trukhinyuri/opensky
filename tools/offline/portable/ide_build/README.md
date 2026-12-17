# OpenSky local Bazel candidates

Open tools/offline/portable as a Bazel workspace with the JetBrains Bazel plugin and its BSP dependency. Import the shared configurations under .run. Use the local SDKs required by the project. The workspace pins Bazel 9.3.3 and declares platforms 1.1.0 and rules_python 2.5.2 from the Bazel Central Registry. A first sync can require the Bazel modules and a compatible Python toolchain. Pre-provision those dependencies on offline hosts.

## Local targets

| Label | Result |
|---|---|
| //:dev | Native development candidate in a fresh temporary directory |
| //:release | Optimized candidate without publication or installation |
| //:latest | Optimized current source snapshot with a distinct identity and input digest |
| //:project_tests | Project tests without launching the installed application |
| //:build_contract | Negative and positive controls for archive integrity, executable headers, paths and coverage counting |
| //:coverage | Language-specific raw coverage in test outputs and coverage.json. Missing or incomplete instrumented data fails the check |
| //:release_check | Verify the release artifact against the current inputs and run the local release checks |
| //:check_all | Suite of product, build contract and component tests. Run coverage and release checks separately |

Run on a native macOS, Linux or Windows worker. Every configuration inherits the selected platform. Named platform profiles are listed in .bazelrc. Each profile must run on a matching architecture with a supported SDK, dependencies and runtime. A compiler, a JSON manifest or a successful cross-build alone cannot demonstrate native execution.

The build target creates a ZIP named after the target with the suffix _archive.zip. Running the binary target validates the ZIP and reports its path and SHA-256. The file candidate.json lists each member hash, source input digest, variant, platform and component. No target downloads a newer product revision, rewrites Git refs, signs using a personal account, publishes or installs a plugin.

## Acceptance boundary

Use the native Node runtime and dependencies that match package-lock.json. Supply the pinned Electron ZIP via OPENSKY_ELECTRON_ZIP or ELECTRON_CACHE and provision the matching electron-builder cache. Native packaging checks the binary in the ZIP before accepting it. Never run a GUI smoke test on a shared foreground desktop. The independent module reads only named product inputs from the containing OpenSky checkout. The existing root Bazel module and its lockfile stay unchanged. Repository downloads are disabled. The root IDEA project also provides OpenSky · Unit Coverage without Electron.

The input fingerprint covers declared files, including local dependencies where applicable. It is not a Git commit or a trusted approval. Verify the exact commit separately in the repository’s mandatory CI. A component archive is not an installed plugin. Coverage totals describe instrumented code only. Retain the file inventory and include unexecuted production modules and native sources in the final coverage review. Empty profiles, missing tests and platform skips cannot qualify a release.
