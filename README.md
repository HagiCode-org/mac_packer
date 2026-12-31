# mac_packer

`mac_packer` packages HagiCode for macOS. It takes `hagicode-desktop`, puts the published Server and Turbo Engine DLC inside it, builds a DMG and a ZIP for `osx-arm64` and `osx-x64`, and uploads them with their metadata to a GitHub release. It follows [`win_store_packer`](https://github.com/HagiCode-org/win_store_packer).

## Run it locally

You need macOS, Node 24, pnpm, Python 3 and a `hagicode-desktop` checkout. Node 26 does not work with Electron Forge.

```sh
pnpm test
node scripts/resolve-release-plan.mjs --tag v0.1.0                # build/release-plan.json
node scripts/build-mac.mjs --platform osx-arm64 --desktop-source ../hagicode-desktop --dry-run
node scripts/build-mac.mjs --platform osx-arm64 --desktop-source ../hagicode-desktop
node scripts/publish-release.mjs --dry-run                        # after both platforms are built
```

`--desktop-ref` builds a Desktop revision other than `HEAD`. `--server-version` on the plan step pins the Server.

Packages and `metadata-<platform>.json` (versions, sizes, SHA-256, signing state) go to `release-assets/`. Publishing adds `release-inventory.json` and refuses to run while a platform is missing.

## R2 and the download index

After the GitHub upload, `scripts/publish-r2.mjs` puts the packages under `<tag>/` in an R2 bucket and adds the release to the bucket's `index.json`, in the shape of the Desktop index. The index site mirrors it at `https://index.hagicode.com/mac/index.json`, and the download page of the website reads that.

It needs the secrets `R2_ENDPOINT`, `R2_BUCKET`, `R2_ACCESS_KEY`, `R2_SECRET_KEY` and `R2_PUBLIC_BASE_URL` (`R2_REGION` is optional). The bucket must be its own, not the Desktop one, with the public domain `dl-mac.hagicode.com`. Without the secrets, and for a draft release, the step only warns. `node scripts/publish-r2.mjs --repository HagiCode-org/mac_packer --dry-run` prints the index entry.

Desktop starts the Server with the .NET runtime it bundles, so both need the same major version. While the published Server is on an older one, the build takes `resources/manifest.yml` from the Desktop revision named in `manifestRefByDotnetMajor` (`config/mac-package.json`). Without an entry it stops early.

## Workflows

| Workflow | Trigger | Does |
| --- | --- | --- |
| `release-draft-action.yml` | push to `main`, manual | Creates or updates the draft release |
| `release-plan-preview.yml` | push, pull request, daily, manual | Tests and shows the Server version that would be packaged |
| `release-publish-scheduled.yml` | manual (daily schedule commented out) | Publishes the newest draft and starts packaging |
| `package-release.yml` | release published, manual | Plan, build both architectures, upload to the release and to R2. A manual run is a dry run unless you turn `dry_run` off |

`.gitea/workflows/sync-main-2way.yml` relays `main` between the NAS and GitHub.

## Signing

Without Apple secrets the workflow succeeds and produces ad-hoc signed packages named `*-unsigned`. With them it signs, notarizes and staples. The signing code lives in `hagicode-desktop` (`scripts/mac-signing.mjs`); how to create the certificate and which secrets to add is in its `docs/macos-release.md`. The signed path has only run against fake commands, never a real certificate.

## Verified on 2026-12-31

Built on an Apple Silicon Mac, unsigned, with Server and DLC 0.2.14:

- DMG and ZIP for both architectures; `codesign --verify --deep --strict` passes.
- The arm64 app copied out of the DMG: its bundled `dotnet` started the bundled Server, `GET /api/health` returned `healthy`.
- The x64 packages contain x86_64 binaries. They were not started.
- The DLC contains only managed assemblies and JSON.

Server 0.2.14 targets .NET 10 and Desktop `main` bundles .NET 11, so these builds pin .NET 10. Remove the `10` entry once a .NET 11 Server is out.

The GitHub workflows pass `actionlint` and have not run on GitHub.

## Going live

1. Push `hagicode-desktop` `main`; this repository builds from it.
2. Push this repository. The hub workflow needs the `GH_SYNC_TOKEN` secret.
3. Create the R2 bucket, give it the domain `dl-mac.hagicode.com` and add the R2 secrets.
4. Run `package-release.yml` with `dry_run` on and check both artifacts.
5. Publish the draft release.
6. Turn the daily schedule in `release-publish-scheduled.yml` back on.

Add the Apple secrets before step 5 if the first public packages should be notarized.
