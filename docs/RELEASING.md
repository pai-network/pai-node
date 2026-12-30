# Releasing

The steps of a release of the PAI home node, in order. They are written for the maintainers; nothing here is needed to use the node.

A release has three parts that must agree: the tag in this repository, the npm package `pai-node`, and the Mac app on the Releases page. The documents tell people to install from npm and from the Releases page, so both must exist before the release notes are posted.

## Before the day

1. Every change is on `main`, and CI passes on that commit.
2. The version is the same in `package.json`, `desktop/package.json` and `NODE_VERSION` in `src/server.ts` (`test/package.test.ts` checks this).
3. `CHANGELOG.md`: rename `## [Unreleased]` to `## [X.Y.Z] - YYYY-MM-DD`, with the day of the tag, reword its first line from "ships as" to "The first release." (or delete it for a later release), and put an empty `## [Unreleased]` above it.
4. `docs/releases/vX.Y.Z.md` holds the release notes. Its two checksums are filled in at step 7.

## The build

5. In a clean checkout of the commit to release, build the node, then build and sign the Mac app (the README's section "The desktop app" explains the two variables):

   ```bash
   npm ci && npm run build
   ```

   ```bash
   cd desktop && npm ci && PAI_SIGN_IDENTITY=... PAI_NOTARY_PROFILE=... npm run package
   ```

   `npm run build` copies the protocol from a sibling `../protocol` folder if there is one. If `git status` shows a change after it, commit the change and start again: the app must be built from a commit.
6. Check the result as a downloaded file, and with the packaged app's own tests:

   ```bash
   npm run check-download
   ```

   ```bash
   PAI_DESKTOP_APP="$PWD/build/out/PAI-darwin-arm64/PAI.app/Contents/MacOS/PAI" npm test
   ```

7. Take the checksums and write them into the release notes in place of `SHA256_OF_DMG` and `SHA256_OF_ZIP`. A rebuild changes them: never copy them from an earlier build.

   ```bash
   shasum -a 256 build/out/PAI-*-mac-arm64.dmg build/out/PAI-*-mac-arm64.zip
   ```

Steps 7 and 8 add commits after the one the app was built from. They may change documents and the `"private"` line of `package.json` only, which the packaged app does not carry (`desktop/scripts/package.mjs` leaves it out). `LICENSE` and `THIRD-PARTY.md` are in the app, so a change to them means building again, like any other change.

## Publishing, in this order

8. Remove `"private": true` from `package.json`, commit it with the release notes, and push `main`. Wait for CI.
9. Publish the npm package from a clean checkout of that commit, so that no stray file ships (`prepack` also empties `dist` first):

   ```bash
   npm publish
   ```

   Then check that `npm view pai-node version` prints the new version.
10. Tag that commit `vX.Y.Z` and push the tag.
11. Create the GitHub release for that tag with the release notes as its text, and attach the `.dmg` and the `.zip` from step 5. Never before steps 9 and 10: the update notice in installed nodes reads "latest release" from GitHub and shows it to everyone within a day, and the notes send people to npm.
12. Check as a stranger would: download the disk image from the release page, compare its checksum with the notes, open it; and run `npm install -g pai-node` on a machine that never had it.
13. Optional, after step 9: list the server in the MCP Registry with `mcp-publisher publish`, which reads `server.json`. Its `version` fields and `mcpName` in `package.json` must match the published package (`test/package.test.ts` checks them against each other).

## When PAI's default relay goes into service

Set `DEFAULT_RELAY_LIVE` to `true` in `src/certificate.ts` in the release that follows. Until then a node on the default relay hides the Devices page and sends the relay nothing while it has no device and no invitation (`src/link/worker.ts`, `test/default-relay.test.ts`). The guide, the README and the changelog say so and must change in the same release.
