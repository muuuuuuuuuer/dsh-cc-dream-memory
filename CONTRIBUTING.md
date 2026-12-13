# Contributing

Bug reports, real-world Dream results and small fixes are the most useful contributions right now.

## Set up

Use Node 22 or newer. Install the locked dependencies, including esbuild for the panel and module boundary checks.

```bash
npm ci
npm test
npm run verify
```

To try your copy in DeepSeek Harness, pack it and add the tarball to a test profile:

```bash
npm pack
dsh plugin --profile web add /absolute/path/to/dsh-cc-dream-memory-<version>.tgz
```

## Publishing to npm

Publish from a clean repository checkout. `prepublishOnly` runs the full verifier before publishing; there are no install-time build scripts.

```bash
npm publish --dry-run
npm whoami --registry=https://registry.npmjs.org/
# If authentication is missing or expired:
npm login --registry=https://registry.npmjs.org/
npm publish
```

After changing the package version, run `node eval/freeze.mjs` and commit the refreshed evaluation manifest with the version update. The smoke tests check that it matches the package version.

`publishConfig` selects the public npm registry and public access. Direct publishing requires account 2FA or a publishing token with the required permission. Check that `npm view dsh-cc-dream-memory@<version> version` resolves after publishing, then tag that commit and create its GitHub Release. The READMEs include both the npm package command and the GitHub install spec.

## Rules for changes

- **Test first.** Write a test that fails, watch it fail, then fix the code.
- **Keep feature branches independent.** Register a feature at its parent entry point. Share lower-level functions directly. Check both import paths and user-visible effects with `node --test test/module-boundaries.test.mjs test/project-invalidation.test.mjs`. See the [module map](docs/ARCHITECTURE.md).
- **Keep the data format readable.** Memories are plain Markdown, and users edit them by hand.
- **Say what you can prove.** Do not claim that a change makes answers better unless you have the evaluation to show it. See [eval/README.md](eval/README.md).
- **Do not paste private data.** Remove memories, session text, paths and keys from issues, tests and logs.

## Project layout

| Path | What is there |
|---|---|
| `index.js`, `src/` | The plugin host side |
| `web/`, `locale/` | Panel sources and translations. Run `npm run build` to regenerate `client.js` |
| `test/` | Tests that run with `node --test` |
| `eval/` | Paired evaluation scenarios, runner and reports |
| `docs/` | Manual, architecture and internal interfaces (mostly in Chinese) |
