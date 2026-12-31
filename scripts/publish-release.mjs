#!/usr/bin/env node
// Uploads the built packages and their metadata to the draft GitHub Release of the tag.
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { runCommand, runCommandResult } from './lib/command.mjs';
import { readJson, writeJson } from './lib/fs-utils.mjs';

export async function publishRelease({ planPath, assetsDirectory, repository, dryRun = false, run = runCommand, runResult = runCommandResult }) {
  const plan = await readJson(planPath);
  const directory = path.resolve(assetsDirectory);
  const metadataFiles = (await readdir(directory)).filter((name) => /^metadata-osx-[a-z0-9]+\.json$/.test(name));
  const platforms = await Promise.all(metadataFiles.map((name) => readJson(path.join(directory, name))));
  const missing = plan.platforms.filter((platformId) => !platforms.some((entry) => entry.platform === platformId));
  if (missing.length) {
    throw new Error(`Refusing to publish: no packages for ${missing.join(', ')}.`);
  }

  const { tag } = plan.release;
  const inventory = { schemaVersion: 1, releaseTag: tag, serverVersion: plan.server.version, platforms: platforms.sort((a, b) => a.platform.localeCompare(b.platform)) };
  const inventoryPath = await writeJson(path.join(directory, 'release-inventory.json'), inventory);
  const files = [...platforms.flatMap((entry) => entry.assets.map((asset) => path.join(directory, asset.name))), inventoryPath];
  const repo = repository ? ['--repo', repository] : [];
  const notes = `Server ${plan.server.version}.${platforms.every((entry) => entry.signed) ? '' : ' These packages are not signed or notarized by Apple.'}`;

  const existing = dryRun ? { code: 1 } : await runResult('gh', ['release', 'view', tag, ...repo, '--json', 'isDraft']);
  const commands = [
    ...(existing.code === 0 ? [] : [['gh', ['release', 'create', tag, ...repo, '--draft', '--title', `HagiCode for macOS ${tag}`, '--notes', notes]]]),
    ['gh', ['release', 'upload', tag, ...files, ...repo, '--clobber']]
  ];
  if (!dryRun) {
    for (const command of commands) {
      await run(...command);
    }
  }
  return { tag, dryRun, commands: commands.map(([command, args]) => [command, ...args].join(' ')), inventory };
}

async function main() {
  const { values } = parseArgs({
    options: {
      plan: { type: 'string', default: 'build/release-plan.json' },
      assets: { type: 'string', default: 'release-assets' },
      repository: { type: 'string', default: process.env.GITHUB_REPOSITORY },
      'dry-run': { type: 'boolean', default: false }
    }
  });
  const result = await publishRelease({ planPath: values.plan, assetsDirectory: values.assets, repository: values.repository, dryRun: values['dry-run'] });
  console.log(JSON.stringify(result, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  await main();
}
