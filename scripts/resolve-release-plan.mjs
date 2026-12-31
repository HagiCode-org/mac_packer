#!/usr/bin/env node
// Resolves the Server and Turbo Engine DLC versions and writes the release plan.
import { appendFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { composePublicAssetUrl, DEFAULT_DLC_PUBLIC_BASE_URL, DEFAULT_SERVER_PUBLIC_BASE_URL } from './lib/artifact-download.mjs';
import { writeJson } from './lib/fs-utils.mjs';
import { DEFAULT_INDEX_SOURCES, resolveIndexRelease } from './lib/index-source.mjs';
import { normalizeGitTag, normalizePlatforms, PACKAGE_CONFIG } from './lib/platforms.mjs';

export async function buildPlan({ releaseTag, serverVersion, platforms, dryRun = false, fetchImpl, serverBaseUrl = DEFAULT_SERVER_PUBLIC_BASE_URL, dlcBaseUrl = DEFAULT_DLC_PUBLIC_BASE_URL } = {}) {
  const tag = normalizeGitTag(releaseTag);
  const selected = normalizePlatforms(platforms);
  const server = await resolveIndexRelease({
    sourceType: 'service',
    indexUrls: DEFAULT_INDEX_SOURCES.service,
    selector: serverVersion || null,
    platforms: selected,
    fetchImpl
  });
  const serverAssets = Object.fromEntries(
    Object.entries(server.assetsByPlatform).map(([platformId, asset]) => [platformId, { ...asset, url: composePublicAssetUrl(serverBaseUrl, asset.path) ?? asset.directUrl }])
  );
  // The DLC is published per Server version under a fixed file name.
  const dlcs = Object.fromEntries(
    Object.values(PACKAGE_CONFIG.dlcs).map((dlc) => [
      dlc.directoryId,
      Object.fromEntries(
        selected.map((platformId) => {
          const name = `hagicode-dlc-${dlc.sourceName}-${server.version}-${PACKAGE_CONFIG.platforms[platformId].runtimeKey}.zip`;
          return [platformId, { name, url: composePublicAssetUrl(dlcBaseUrl, `${dlc.directoryId}/${server.version}/${name}`) }];
        })
      )
    ])
  );
  return {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    release: { tag, version: tag.slice(1) },
    platforms: selected,
    platformMatrix: { include: selected.map((platformId) => ({ platform: platformId, ...PACKAGE_CONFIG.platforms[platformId] })) },
    server: { version: server.version, indexUrl: server.manifestUrl, assetsByPlatform: serverAssets },
    dlcs,
    dryRun
  };
}

export async function assertPlanDownloadable(plan, fetchImpl = globalThis.fetch) {
  const urls = plan.platforms.flatMap((platformId) => [
    plan.server.assetsByPlatform[platformId].url,
    ...Object.values(plan.dlcs).map((assets) => assets[platformId].url)
  ]);
  for (const url of urls) {
    const response = await fetchImpl(url, { method: 'HEAD' });
    if (!response.ok) {
      throw new Error(`Release plan input is not downloadable (${response.status}): ${url}`);
    }
  }
}

async function main() {
  const { values } = parseArgs({
    options: {
      tag: { type: 'string' },
      'server-version': { type: 'string' },
      platforms: { type: 'string' },
      output: { type: 'string', default: 'build/release-plan.json' },
      'dry-run': { type: 'boolean', default: false }
    }
  });
  const plan = await buildPlan({ releaseTag: values.tag, serverVersion: values['server-version'], platforms: values.platforms, dryRun: values['dry-run'] });
  await assertPlanDownloadable(plan);
  await writeJson(path.resolve(values.output), plan);
  if (process.env.GITHUB_OUTPUT) {
    await appendFile(process.env.GITHUB_OUTPUT, `platform_matrix=${JSON.stringify(plan.platformMatrix)}\nrelease_tag=${plan.release.tag}\n`);
  }
  console.log(JSON.stringify(plan, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  await main();
}
