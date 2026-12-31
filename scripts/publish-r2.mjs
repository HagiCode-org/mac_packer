#!/usr/bin/env node
// Uploads the built packages to their own R2 bucket and records the release in the bucket's index.json.
// The index has the shape of the Desktop index, so the index site and the website read it the same way.
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { runCommand, runCommandResult } from './lib/command.mjs';
import { readJson, writeJson } from './lib/fs-utils.mjs';

// A separate bucket: the Desktop index is generated from every object in the Desktop bucket.
const REQUIRED = ['R2_ENDPOINT', 'R2_BUCKET', 'R2_ACCESS_KEY', 'R2_SECRET_KEY', 'R2_PUBLIC_BASE_URL'];

export function mergeIndex(index, entry, now) {
  const numbers = (version) => version.replace(/^v/, '').split('-')[0].split('.').map(Number);
  const newestFirst = (a, b) => {
    const [left, right] = [numbers(a.version), numbers(b.version)];
    const i = left.findIndex((part, at) => part !== right[at]);
    // Same numbers: the release sorts before its prereleases.
    return i >= 0 ? right[i] - left[i] : a.version.includes('-') - b.version.includes('-') || b.version.localeCompare(a.version);
  };
  const versions = [...(index?.versions ?? []).filter((other) => other.version !== entry.version), entry].sort(newestFirst);
  const stable = versions.map((other) => other.version).filter((version) => !version.includes('-'));
  return { updatedAt: now.toISOString(), versions, channels: { stable: { latest: stable[0] ?? null, versions: stable } } };
}

export async function publishR2({
  inventoryPath,
  assetsDirectory,
  repository,
  env = process.env,
  dryRun = false,
  now = new Date(),
  run = runCommand,
  runResult = runCommandResult
}) {
  const missing = REQUIRED.filter((name) => !env[name]);
  if (missing.length && !dryRun) {
    return { skipped: `R2 is not configured (missing ${missing.join(', ')}).` };
  }
  if (!repository) {
    throw new Error('--repository is required for the GitHub download links.');
  }

  const inventory = await readJson(inventoryPath);
  const tag = inventory.releaseTag;
  if (!dryRun) {
    const view = await runResult('gh', ['release', 'view', tag, '--repo', repository, '--json', 'isDraft']);
    if (view.code !== 0) {
      throw new Error(`Cannot read release ${tag}: ${view.stderr}`);
    }
    if (JSON.parse(view.stdout).isDraft) {
      return { skipped: `Release ${tag} is still a draft, so it is not listed for download.` };
    }
  }

  const base = (env.R2_PUBLIC_BASE_URL || 'https://r2.invalid').replace(/\/+$/, '');
  const assets = inventory.platforms.flatMap((platform) => platform.assets).map((asset) => {
    const key = `${tag}/${asset.name}`;
    const url = `${base}/${key}`;
    return {
      name: asset.name,
      path: key,
      size: asset.size,
      sha256: asset.sha256,
      lastModified: now.toISOString(),
      directUrl: url,
      downloadSources: [
        { kind: 'official', label: 'Official', url, primary: true },
        { kind: 'github-release', label: 'GitHub Release', url: `https://github.com/${repository}/releases/download/${tag}/${asset.name}`, primary: false }
      ]
    };
  });
  const entry = { version: tag, serverVersion: inventory.serverVersion, assets };
  if (dryRun) {
    return { dryRun, index: mergeIndex(null, entry, now) };
  }

  const awsEnv = {
    ...env,
    AWS_ACCESS_KEY_ID: env.R2_ACCESS_KEY,
    AWS_SECRET_ACCESS_KEY: env.R2_SECRET_KEY,
    AWS_DEFAULT_REGION: env.R2_REGION || 'auto',
    // R2 rejects the default integrity checksums of recent AWS CLI releases.
    AWS_REQUEST_CHECKSUM_CALCULATION: 'when_required',
    AWS_RESPONSE_CHECKSUM_VALIDATION: 'when_required'
  };
  const aws = (args, options = {}) => run('aws', [...args, '--endpoint-url', env.R2_ENDPOINT], { env: awsEnv, ...options });
  const object = (key) => `s3://${env.R2_BUCKET}/${key}`;
  const work = await mkdtemp(path.join(os.tmpdir(), 'mac-r2-'));
  try {
    // A listing tells "no index yet" apart from a failed read, which must never replace the history.
    const listing = await aws(['s3api', 'list-objects-v2', '--bucket', env.R2_BUCKET, '--prefix', 'index.json', '--output', 'json'], { stdio: 'pipe' });
    const exists = (JSON.parse(listing.stdout || '{}').Contents ?? []).some((item) => item.Key === 'index.json');
    let previous = null;
    if (exists) {
      const file = path.join(work, 'previous.json');
      await aws(['s3', 'cp', object('index.json'), file]);
      previous = JSON.parse(await readFile(file, 'utf8'));
    }

    for (const asset of assets) {
      await aws(['s3', 'cp', path.join(assetsDirectory, asset.name), object(asset.path)]);
    }
    // The index goes last, so it never names an object that is not there.
    const index = mergeIndex(previous, entry, now);
    const indexPath = await writeJson(path.join(work, 'index.json'), index);
    await aws(['s3', 'cp', indexPath, object('index.json'), '--content-type', 'application/json', '--cache-control', 'no-cache']);
    return { index };
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

async function main() {
  const { values } = parseArgs({
    options: {
      inventory: { type: 'string', default: 'release-assets/release-inventory.json' },
      assets: { type: 'string', default: 'release-assets' },
      repository: { type: 'string', default: process.env.GITHUB_REPOSITORY },
      'dry-run': { type: 'boolean', default: false }
    }
  });
  const result = await publishR2({ inventoryPath: values.inventory, assetsDirectory: values.assets, repository: values.repository, dryRun: values['dry-run'] });
  if (result.skipped) {
    console.log(`::warning::${result.skipped}`);
    return;
  }
  console.log(JSON.stringify(result, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  await main();
}
