# stc

## Contents

- [Destiny](#destiny)
- [Project structure](#project-structure)
- [Stack and tools](#stack-and-tools)
- [Install](#install)
- [Connect a device](#connect-a-device)
- [Development](#development)
- [Releasing](#releasing)
- [License](#license)

## Destiny

`stc` lets developers and testers use their local Android SDK tools with
devices on an [STF](https://github.com/DeviceFarmer/stf) farm. Sign in with an
STF access token, list available Android devices, and connect by serial. The
CLI reserves a free device and exposes the tunnel on a local port for Android
Studio and `adb`. The farm serves the tunnel through the authenticated ADB
gateway. [Gateway setup and testing](https://github.com/DeviceFarmer/stf/pull/1193)

## Project structure

Selected files and directories.

```text
.
├── src/                          # CLI implementation
│   ├── stc.mts                    # Executable entry point
│   ├── cli.mts                    # Command parsing and terminal output
│   ├── auth.mts                   # STF sign-in and saved-profile commands
│   ├── keychain.mts               # Token storage through macOS Keychain
│   └── client.mts                 # Device listing and the local ADB tunnel
├── test/                         # CLI, auth, and tunnel tests
├── .github/                      # CI and npm releases
│   ├── scripts/check-package.sh   # Installs and runs the packed CLI
│   └── workflows/                # Tests, prepares releases, and publishes to npm
├── package.json                  # Runtime requirements, dependencies, and npm scripts
└── tsconfig.build.json           # Emits the JavaScript shipped in the npm package
```

## Stack and tools

| Tool | Role |
| --- | --- |
| Node.js 22.18 or later | Runs the CLI and its tests |
| TypeScript | Builds the CLI as JavaScript modules |
| macOS Keychain | Stores the active STF profile and access token |
| Android SDK Platform-Tools | Provides the local `adb` daemon and client |
| `ws` | Carries ADB traffic over secure WebSocket |
| npm | Runs the build scripts, packs the CLI, and distributes it |

## Install

Use macOS for interactive sign-in and saved profiles. Install
[Android SDK Platform-Tools](https://developer.android.com/tools/releases/platform-tools)
and put `adb` on your `PATH`, or pass its absolute path with `--adb` when
connecting.

After the first npm release, install with Node.js 22.18 or later.

```sh
npm install --global @devicefarmer/stc
```

Once the formula is published in the
[DeviceFarmer Homebrew tap](https://github.com/DeviceFarmer/homebrew-tap), you
can also install with Homebrew.

```sh
brew install devicefarmer/tap/stc
```

Run `stc --version` to verify the installation. To try the CLI before the first
release, follow the build steps in [Development](#development).

## Connect a device

Create an STF access token in your account settings. Register your public ADB
key, usually `~/.android/adbkey.pub`, under **Settings → Keys → ADB Keys**.
Replace the example URL with your farm's HTTPS origin and paste the token at
the hidden prompt. If you used a prototype build with its own Keychain entry,
sign in once to save a profile for this CLI.

```sh
stc auth login --server https://stf.example.com
stc auth status
stc adb list
```

The list shows available Android devices and devices reserved by your
account. Replace `DEVICE_SERIAL` with a serial from the list.

```sh
stc adb connect DEVICE_SERIAL
```

Connecting reserves an available device and prints a local ADB endpoint.
Keep `stc` running and use the printed endpoint in another terminal. For
example, if it prints `127.0.0.1:5557`, verify the connection with this command.

```sh
adb -s 127.0.0.1:5557 shell getprop ro.product.model
```

Press Ctrl+C to close the tunnel. Use **Stop Using** in STF to end the
reservation. Run `stc auth logout` to clear the saved profile.

Terminal output uses color unless `NO_COLOR` is set. Redirected `adb list`
output is tab-separated and includes the column headers even when the list is
empty. For scripted connections, see `stc adb connect --help`.

## Development

From a checkout of this repository, run the checks and build the CLI. The
tunnel tests use `openssl` to create local TLS certificates.

```sh
npm ci
npm run lint
npm run typecheck
npm test
npm run build
node dist/stc.mjs --help
```

To try a command from this checkout, use `node dist/stc.mjs` in place of
`stc`. Tests run against the TypeScript sources. The npm package ships the
compiled JavaScript in `dist/` so Node can run it under `node_modules`.

Run [`.github/scripts/check-package.sh`](.github/scripts/check-package.sh)
after building to reproduce the CI check that installs the packed tarball and
runs the installed CLI. See [Contributing](CONTRIBUTING.md) for pull requests.

## Releasing

1. Run [**Prepare release**](.github/workflows/prepare-release.yml) with the new
   version, without a `v` prefix.
2. Open the pull request it suggests, label it `ignore-for-release`, and merge
   it once the checks pass.

For the first release, one of the npm organization maintainers publishes from
the merged release commit. Sign in to npm with an account that can publish
under the `@devicefarmer` scope, then build, verify, and publish the package.

```sh
npm ci
npm test
npm run build
.github/scripts/check-package.sh
npm publish --access public
```

After npm lists the version, run [**Release**](.github/workflows/release.yml) on
the default branch with the same version and select `already-published`. The
workflow verifies the npm version before tagging the commit and creating the
GitHub release from [`CHANGELOG.md`](CHANGELOG.md).

For later releases, configure the [npm trusted publisher](https://docs.npmjs.com/trusted-publishers/)
for `DeviceFarmer/stc` and `release.yml` with permission for `npm publish`.
Run **Release** with the default `oidc` mode. It builds, tests, and publishes to
npm before creating the tag and GitHub release. If npm publication succeeded
and only the GitHub step needs retrying, rerun the failed job or use
`already-published` on the same release commit.

## License

[Apache License 2.0](LICENSE). See also [NOTICE](NOTICE).
