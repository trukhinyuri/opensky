# OpenSky on macOS

## Run, test and release

Use the checkout root in IntelliJ IDEA. The shared configurations are Shell Script configurations in `.run`. Each invokes `tools/idea.sh` and the installed Bazel. No IDE project settings, Git hosting, publishing identity or background job is required.

| IDEA configuration | Terminal equivalent | Result |
|---|---|---|
| OpenSky · Run | `bazel run //:opensky` | Launch a verified app from a private folder under `dist`. Quit with ⌘Q. |
| OpenSky · Build | `bazel build //:opensky` | Build the launcher, native material and ZIP. |
| OpenSky · Tests | `bazel test //... --nocache_test_results` | Unit and integration checks, synthetic Electron interactions and a package audit. |
| OpenSky · Release | `bash tools/idea.sh release` | Test the optimized build, then return the same ZIP at `bazel-bin/Opensky-mac.zip`. |

The default npm build, start, test, pack and dist commands route through Bazel. The local macOS ZIP has an ad hoc signature for local execution. There is no automatic deployment, polling for releases, Developer ID signing or notarization. Run opens the usual profile. If OpenSky is already open, its single-instance behavior brings that copy forward. Quit it first to verify a new binary. `tools/run.sh` removes only its own temporary directory on exit.

## Offline inputs

This path was developed on Apple Silicon with Bazel 9.3.3, Node 26, npm, the macOS 27 SDK, system signing tools and the locked Electron 45.7.0 runtime. The build blocks repository downloads. It needs an existing compatible `node_modules` tree and the Electron ZIP in the local Electron cache or at `OPENSKY_ELECTRON_ZIP`. The runtime is checked against Electron's installed SHA-256 manifest and the locked version. The module and npm lock files alone do not contain the complete dependencies.

Bazel 9 resolves the transitive module graph of its own bundled tools before it analyzes build targets. It reads registry metadata for several versions of some modules. The checked-in source under `tools/offline` provides the small host platform and single-file shell rules this project needs. It contains no download cache. The test execution group uses the host's interpreter. The build does not use `dist/bazel-vendor`, a running Bazel server or global Bazel configuration to generate these rules.

### Prepare a second source tree on this Mac

With the usual local repository cache intact, an existing installed dependency tree and an accessible Electron ZIP are enough. With a new Bazel user root, seed **only** the manifests whose hashes match `MODULE.bazel.lock`. In the new source tree, set `SOURCE` to a trusted checkout with the same locked dependency versions. Use a new, nonexistent folder for `ROOT`.

```sh
SOURCE=/absolute/path/to/prepared/opensky
CACHE=$(cd "$SOURCE" && bazel info repository_cache)
ROOT="$(mktemp -d)/bazel"
node tools/prepare-offline.js "$ROOT" "$SOURCE" "$CACHE"
bazel --batch --output_user_root="$ROOT" build //:opensky
bazel --batch --output_user_root="$ROOT" test //... --nocache_test_results
```

The preparation tool verifies package versions, creates a link to the existing `node_modules` only if absent and copies local registry descriptors by hash into the new Bazel root. The installed packages are trusted local inputs. Package versions do not prove integrity of every installed npm file. If any metadata or runtime is missing, restore it from a trusted local copy first. Nothing here installs software or downloads a missing package. A completely empty machine cannot build from source alone. A successful functional build does not imply byte-for-byte identical signed archives.

### Verification

```sh
node tools/check-bundle.js bazel-bin/Opensky-mac.zip
node tools/check-bundle.js /Applications/Opensky.app
```

The verifier checks the signature, bundle ID, version, audio entitlements, native library, entry point and packaged source bytes. It runs regressions on an isolated extraction of the app, using simulated inputs. These checks do not exercise the user's apps, grant permissions or certify real provider responses. Run the same check from the exact source revision used to build the ZIP.

## Using the panel

Press Control Space, or use the free shortcut shown under **Settings → General** if another app owns it. Type and press Return. Shift Return inserts a line break. Up and Down navigate this launch's recent commands. Escape clears a focused draft first. The panel snaps to the top left, center or top right of the selected display. Move it by dragging an empty part of the capsule. Hover to reveal its close control.

Use ⌘D or the microphone to speak, then expand the voice pill to type. Muting ends the current live input and clears unfinished speech. Unmute starts a fresh session. Stop cancels the pending task and ends capture. Where available, ⌘⇧. or two presses of Escape within a second stop a task outside the input field. Stop cannot undo input already delivered to another application. To remove marks, hover over one and click the close control or type `clear annotations`.

Use ⌘, or the context menu for Settings. The provider, model and language are in **Provider**. **General** holds the keyboard shortcut, display, action speed and custom instructions. Model speed appears only for advertised tiers. Action speed adjusts local pointer and typing behavior. No comparison of model quality or execution speed follows from these settings.

## Local speech and vision

The OpenAI-compatible option accepts a loopback API root and an explicit vision model ID. The configured server must already be running and must support image input and Chat Completions tools. Switching the API root clears the old key and turns off automatic listening and control-label sharing.

Local Whisper is an independent multilingual `whisper-server` process. OpenSky checks its current health on the Provider and Permissions tabs and again when starting voice. It does not start a server, add a login item or alter macOS permissions. Closing the Terminal process or restarting macOS can make speech unavailable. Text remains available. Restart the existing binary in a foreground shell, with the locally installed multilingual model, then use the microphone again. Leave the Terminal process running.

```sh
"$WHISPER_SERVER" --host 127.0.0.1 --port 8178 --model "$WHISPER_MODEL" --language auto
```

An optional, separate CLI check uses synthetic speech and the installed code. It never reads the user profile or the Keychain, records a microphone, executes a desktop action or transmits a real screen.

```sh
node scripts/verify-local-chain.js /Applications/Opensky.app
```

Add a local model ID and port as positional arguments for an unauthenticated static image check. An authenticated endpoint may reject it with HTTP 401. Verify that connection separately through the normal app. An image fixture cannot establish that the installed app has Screen Recording or Accessibility access. The CLI is excluded from the release.
