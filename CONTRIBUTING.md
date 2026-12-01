# Contributing

Pull requests are welcome.

1. Fork the repository and create a branch from `master`, one change per branch.
2. Add tests for your change where you can.
3. Run `npm run lint`, `npm run typecheck` and `npm test` before you push.
   CI runs them on every pull request, on each supported Node.js version.
4. Sign off every commit (`git commit -s`) to certify the
   [Developer Certificate of Origin](https://developercertificate.org/).
   The DCO check fails on commits without a `Signed-off-by` line.
5. Open a pull request against `master`.

Please don't change the `version` field in `package.json`; releases set it.

## License

By contributing, you agree to license your contribution under the
[Apache License 2.0](LICENSE).
