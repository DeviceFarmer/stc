# stc

`stc` is a command-line client for [STF](https://github.com/DeviceFarmer/stf).
It signs in to an STF server with an access token and connects your local `adb`
to a device in STF. `stc adb connect SERIAL` reserves the device, opens an
authenticated tunnel to it through the server's ADB gateway and runs
`adb connect` on a local port, so `adb`, Android Studio and other tools see the
device as if it were plugged in.

> **Status:** work in progress. The CLI is moving here from
> [DeviceFarmer/stf#1193](https://github.com/DeviceFarmer/stf/pull/1193), which
> also adds the ADB gateway to STF. Nothing is published to npm yet; until then
> this repository only has a placeholder that prints its version.

## Install

After the first release:

```sh
npm install --global @devicefarmer/stc
```

You need Node.js 22.18 or newer and `adb` on your `PATH`.

## Development

```sh
npm ci
npm run lint
npm run typecheck
npm test
npm run build
```

The sources are TypeScript (`src/*.mts`), which Node runs directly, so the tests
need no build step. The npm package ships the compiled JavaScript from `dist/`
instead, because Node does not strip types from files under `node_modules`.
CI installs the packed tarball and runs `stc --version` to check that.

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
