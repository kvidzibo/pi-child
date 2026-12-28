# Development and publishing

For contributors and maintainers.

## Development

```sh
npm ci
npm run check
npm test
```

The integration test uses real Pi RPC and print processes with an isolated agent
directory and local HTTP model fixture. It does not need credentials.

## Publishing

Pushes to `main` run the Node 22 and 24 test matrix, then publish
`@kvidzibo/pi-child` with npm provenance if the version is new. Registry errors
stop the release. To release a new version, bump `package.json` and
`package-lock.json` together in a PR. No Git tag or npm token secret is needed.

One-time setup:

1. Before merging the workflow, approve the staged public release on npm or,
   if none is staged, run `npm ci --ignore-scripts` and `npm publish --access public`
   from the initial release checkout.
2. After merging the workflow, configure [npm trusted publishing](https://docs.npmjs.com/trusted-publishers/)
   for GitHub Actions in the package settings. Use owner `kvidzibo`, repository
   `pi-child`, workflow `publish.yml`, no environment, and allow direct `npm publish`.
3. Merge the next version bump within npm's two-day validation window.
