# stc

`stc` is a command-line client for [STF](https://github.com/DeviceFarmer/stf).
It signs in to an STF server with an access token and connects your local `adb`
to a device in STF. `stc adb connect SERIAL` reserves the device, opens an
authenticated tunnel to it through the server's ADB gateway and runs
`adb connect` on a local port, so `adb`, Android Studio and other tools see the
device as if it were plugged in.

The STF deployment must include the authenticated ADB gateway.
[Gateway changes and deployment testing](https://github.com/DeviceFarmer/stf/pull/1193)

## Install

After the first release:

```sh
npm install --global @devicefarmer/stc
```

You need Node.js 22.18 or newer and Android SDK Platform-Tools. Sign-in and
the saved profile use macOS Keychain. Put `adb` on your `PATH` or pass its
absolute path with `--adb` when connecting.

## Connect a device

Create an STF access token in your account settings and paste it at the hidden
prompt. Replace the example origin with the HTTPS origin of your farm.
If you used a prototype build with its own Keychain entry, sign in once to
save a profile for this CLI.

```sh
stc auth login --server https://stf.example.com
stc auth status
stc adb list
stc adb connect DEVICE_SERIAL
```

`stc adb list` shows available devices and devices reserved by your account.
Register your public ADB key (usually `~/.android/adbkey.pub`) in STF under
**Settings → Keys → ADB Keys**. Connecting reserves an available device and
prints a local `127.0.0.1:PORT` endpoint. Keep `stc` running while you use
`adb -s 127.0.0.1:PORT` in another terminal. Press Ctrl+C to close the tunnel.
Use **Stop Using** in STF to release the reservation. Run `stc auth logout`
to clear the saved profile.

Terminal output uses color unless `NO_COLOR` is set. Redirected `adb list`
output is tab-separated. For scripted connections, see `stc adb connect --help`.

## Development

```sh
npm ci
npm run lint
npm run typecheck
npm test
npm run build
node dist/stc.mjs --help
```

The sources are TypeScript (`src/*.mts`), which Node runs directly, so the tests
need no build step. The npm package ships the compiled JavaScript from `dist/`
instead, because Node does not strip types from files under `node_modules`.
CI installs the packed tarball and runs the installed CLI to check its entry
point and command help. Run `.github/scripts/check-package.sh` after building
to reproduce that check locally.

## Releasing

As in the other DeviceFarmer packages:

1. Run the **Prepare release** workflow with the new version.
2. Open the pull request it suggests, label it `ignore-for-release`, and merge
   it once the checks pass.
3. Run the **Release** workflow with the same version. It tags the commit,
   creates the GitHub release from `CHANGELOG.md` and publishes to npm through
   trusted publishing (OIDC), without an npm token.

## License

[Apache License 2.0](LICENSE). See also [NOTICE](NOTICE).
