#!/usr/bin/env node
// Builds the DMG and ZIP of one platform: Desktop worktree, Server + DLC payload, Forge.
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { copyFile, cp, readdir, readFile, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { downloadFromSource } from './lib/artifact-download.mjs';
import { runCommand } from './lib/command.mjs';
import { cleanDir, ensureDir, pathExists, readJson, writeJson } from './lib/fs-utils.mjs';
import { resolveRuntimeRoot, resolveStructuredDlcPayloadRoot, stageStructuredDlcPayload, validateServerPayloadRoot, validateStructuredDlcPayloadRoot } from './lib/payload.mjs';
import { getPlatformConfig, PACKAGE_CONFIG } from './lib/platforms.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function downloadAndExtract(url, archivePath, destination) {
  await downloadFromSource({ sourceUrl: url, destinationPath: archivePath });
  await cleanDir(destination);
  // unzip and tar keep the executable bits of the apphost binaries.
  await runCommand(archivePath.endsWith('.zip') ? 'unzip' : 'tar', archivePath.endsWith('.zip') ? ['-oq', archivePath, '-d', destination] : ['-xzf', archivePath, '-C', destination]);
}

// Desktop starts the Server with its bundled .NET runtime, so both must share a major version.
// While the published Server is older than Desktop's runtime, the manifest of an earlier Desktop revision pins it.
export async function assertRuntimeCompatible(runtimeRoot, desktopManifestPath, run = runCommand) {
  const bundledMajor = async () => /^ +embeddedRuntime:[\s\S]*?^ +releaseVersion: *["']?(\d+)\./m.exec(await readFile(desktopManifestPath, 'utf8'))?.[1];
  const { runtimeOptions } = await readJson(path.join(runtimeRoot, 'lib', 'PCode.Web.runtimeconfig.json'));
  const required = [runtimeOptions.framework, ...(runtimeOptions.frameworks ?? [])].find(Boolean)?.version?.split('.')[0];
  let bundled = await bundledMajor();
  const ref = PACKAGE_CONFIG.desktop.manifestRefByDotnetMajor?.[required];
  if (bundled && bundled !== required && ref) {
    await run('git', ['-C', path.resolve(desktopManifestPath, '..', '..'), 'checkout', ref, '--', 'resources/manifest.yml']);
    bundled = await bundledMajor();
  }
  if (!bundled || !required || bundled !== required) {
    throw new Error(`Server needs .NET ${required ?? '?'} but this Desktop revision bundles .NET ${bundled ?? '?'}. Publish a matching Server or pass --desktop-ref.`);
  }
}

export async function stagePayload({ plan, platformId, workDirectory, injectionRoot, desktopManifestPath }) {
  const serverAsset = plan.server.assetsByPlatform[platformId];
  if (!serverAsset) {
    throw new Error(`The release plan has no Server asset for ${platformId}.`);
  }
  const downloads = await ensureDir(path.join(workDirectory, 'downloads'));
  const serverDirectory = path.join(workDirectory, 'server');
  await downloadAndExtract(serverAsset.url, path.join(downloads, serverAsset.name), serverDirectory);
  const runtimeRoot = await resolveRuntimeRoot(serverDirectory);
  if (!runtimeRoot) {
    throw new Error(`No server runtime found in ${serverAsset.name}.`);
  }
  await validateServerPayloadRoot(runtimeRoot, platformId);
  if (desktopManifestPath) {
    await assertRuntimeCompatible(runtimeRoot, desktopManifestPath);
  }

  const dlcs = [];
  for (const dlcConfig of Object.values(PACKAGE_CONFIG.dlcs)) {
    const asset = plan.dlcs[dlcConfig.directoryId][platformId];
    const dlcDirectory = path.join(workDirectory, dlcConfig.directoryId);
    await downloadAndExtract(asset.url, path.join(downloads, asset.name), dlcDirectory);
    const dlcRoot = await resolveStructuredDlcPayloadRoot(dlcDirectory, dlcConfig);
    if (!dlcRoot) {
      throw new Error(`No ${dlcConfig.directoryId} payload found in ${asset.name}.`);
    }
    const validation = await validateStructuredDlcPayloadRoot(dlcRoot, { ...dlcConfig, platformId, packageFileName: asset.name });
    await stageStructuredDlcPayload({ runtimeRoot, dlcRoot, dlcConfig, validation });
    dlcs.push({ dlcId: validation.dlcId, version: validation.version, fileName: asset.name });
  }

  await rm(injectionRoot, { recursive: true, force: true });
  await cp(runtimeRoot, injectionRoot, { recursive: true, verbatimSymlinks: true });
  return { serverVersion: plan.server.version, serverFileName: serverAsset.name, dlcs };
}

async function sha256(filePath) {
  const hash = createHash('sha256');
  await pipeline(createReadStream(filePath), hash);
  return hash.digest('hex');
}

// Renames Forge outputs to stable release asset names and records them.
export async function collectReleaseAssets({ plan, platformId, packageDirectory, outputDirectory, payload, desktopRevision = null, signed = false }) {
  await ensureDir(outputDirectory);
  const produced = await readdir(packageDirectory);
  const assets = [];
  for (const extension of ['.dmg', '.zip']) {
    const source = produced.find((name) => name.endsWith(extension));
    if (!source) {
      throw new Error(`Desktop build produced no ${extension} in ${packageDirectory}.`);
    }
    const name = `hagicode-${plan.release.tag}-${platformId}${signed ? '' : '-unsigned'}${extension}`;
    const destination = path.join(outputDirectory, name);
    await copyFile(path.join(packageDirectory, source), destination);
    assets.push({ name, size: (await stat(destination)).size, sha256: await sha256(destination) });
  }
  const metadata = { schemaVersion: 1, releaseTag: plan.release.tag, platform: platformId, signed, notarized: signed, desktopRevision, ...payload, assets };
  await writeJson(path.join(outputDirectory, `metadata-${platformId}.json`), metadata);
  return metadata;
}

export async function buildMacPackage({ planPath, platformId, desktopSource, desktopRef = 'HEAD', workspace, outputDirectory, dryRun = false, run = runCommand }) {
  const plan = await readJson(planPath);
  const { arch } = getPlatformConfig(platformId);
  const source = path.resolve(desktopSource ?? path.join(repoRoot, PACKAGE_CONFIG.desktop.sourcePath));
  const workDirectory = path.resolve(workspace ?? path.join(repoRoot, 'build', platformId));
  const desktop = path.join(workDirectory, 'desktop');
  const steps = [
    ['git', ['-C', source, 'worktree', 'add', '--detach', '--force', desktop, desktopRef]],
    ['pnpm', ['install', '--frozen-lockfile'], { cwd: desktop }],
    ['pnpm', ['version', plan.release.version, '--no-git-tag-version', '--no-git-checks', '--allow-same-version'], { cwd: desktop }],
    ['pnpm', ['run', `build:mac:${arch}`], { cwd: desktop, env: { ...process.env, CSC_IDENTITY_AUTO_DISCOVERY: 'false', HAGICODE_EMBEDDED_DOTNET_PLATFORM: platformId } }]
  ];
  if (dryRun) {
    return { dryRun: true, platform: platformId, serverAsset: plan.server.assetsByPlatform[platformId]?.url, steps: steps.map(([command, args]) => [command, ...args].join(' ')) };
  }
  if (!(await pathExists(path.join(source, 'package.json')))) {
    throw new Error(`Desktop source not found at ${source}; pass --desktop-source.`);
  }

  if (await pathExists(desktop)) {
    await run('git', ['-C', source, 'worktree', 'remove', '--force', desktop]);
  }
  await cleanDir(workDirectory);
  await run('git', ['-C', source, 'worktree', 'prune']);
  await run(...steps[0]);
  const payload = await stagePayload({ plan, platformId, workDirectory, injectionRoot: path.join(desktop, PACKAGE_CONFIG.desktop.runtimeInjectionPath), desktopManifestPath: path.join(desktop, 'resources', 'manifest.yml') });
  for (const step of steps.slice(1)) {
    await run(...step);
  }
  const revision = await run('git', ['-C', desktop, 'rev-parse', 'HEAD'], { stdio: 'pipe' });
  return collectReleaseAssets({
    plan,
    platformId,
    packageDirectory: path.join(desktop, 'pkg'),
    outputDirectory: path.resolve(outputDirectory ?? path.join(repoRoot, 'release-assets')),
    payload,
    desktopRevision: revision?.stdout?.trim() || null,
    signed: process.env.HAGICODE_ENABLE_MAC_SIGNING === 'true'
  });
}

async function main() {
  const { values } = parseArgs({
    options: {
      plan: { type: 'string', default: 'build/release-plan.json' },
      platform: { type: 'string' },
      'desktop-source': { type: 'string' },
      'desktop-ref': { type: 'string' },
      workspace: { type: 'string' },
      output: { type: 'string' },
      'dry-run': { type: 'boolean', default: false }
    }
  });
  if (!values.platform) {
    throw new Error('build-mac requires --platform osx-arm64|osx-x64.');
  }
  const result = await buildMacPackage({ planPath: values.plan, platformId: values.platform, desktopSource: values['desktop-source'], desktopRef: values['desktop-ref'], workspace: values.workspace, outputDirectory: values.output, dryRun: values['dry-run'] });
  console.log(JSON.stringify(result, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  await main();
}
