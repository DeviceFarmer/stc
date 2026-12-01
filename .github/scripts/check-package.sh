#!/usr/bin/env bash
#
# Packs the built package, installs the tarball the way a user would
# (npm install -g) into a temporary prefix and runs the installed stc.
#
# Node runs TypeScript from a checkout but refuses to strip types from files
# under node_modules (ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING), so tests
# that run the sources cannot catch a package that ships .mts or a bin that
# points at the sources. Run it after npm run build.
#

set -euo pipefail

dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT

npm pack --pack-destination "$dir" --json > "$dir/pack.json"
node -e '
  var files = require(process.argv[1])[0].files.map(function(file) { return file.path })
  console.log(files.join("\n"))
  var sources = files.filter(function(file) { return /\.[cm]?ts$/.test(file) })
  if (sources.length) {
    console.error("::error::the package ships TypeScript, which Node will not run from node_modules: " + sources.join(", "))
    process.exit(1)
  }
' "$dir/pack.json"

npm install --global --prefix "$dir/prefix" --no-audit --no-fund "$dir"/*.tgz

expected=$(node -p 'require("./package.json").version')
# From another directory, so nothing resolves against the checkout.
actual=$(cd / && "$dir/prefix/bin/stc" --version)
case "$actual" in
  *"$expected"*) echo "installed stc reports $expected" ;;
  *)
    echo "::error::installed stc --version printed '$actual', expected $expected"
    exit 1
    ;;
esac
