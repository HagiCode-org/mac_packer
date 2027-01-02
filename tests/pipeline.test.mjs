import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { assertRuntimeCompatible, buildMacPackage, collectReleaseAssets, stagePayload } from '../scripts/build-mac.mjs';
import { runCommand } from '../scripts/lib/command.mjs';
import { writeJson } from '../scripts/lib/fs-utils.mjs';
import { publishRelease } from '../scripts/publish-release.mjs';
import { assertPlanDownloadable, buildPlan } from '../scripts/resolve-release-plan.mjs';

const index = {
  versions: [
    { version: '0.2.9', assets: [] },
    {
      version: '0.2.14',
      assets: ['osx-arm64', 'osx-x64'].flatMap((platform) => [`0.2.14/hagicode-0.2.14-${platform}-fixed.zip`, `0.2.14/hagicode-0.2.14-${platform}-nort.zip`])
    }
  ]
};
const fetchImpl = async () => new Response(JSON.stringify(index), { headers: { 'content-type': 'application/json' } });

async function temp(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'mac-packer-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

const createPlan = (overrides) => buildPlan({ releaseTag: '1.2.3', fetchImpl, ...overrides });

test('the plan takes the latest nort Server and the matching DLC for both macOS architectures', async () => {
  const plan = await createPlan();
  assert.equal(plan.release.tag, 'v1.2.3');
  assert.deepEqual(plan.platforms, ['osx-arm64', 'osx-x64']);
  assert.equal(plan.server.assetsByPlatform['osx-x64'].url, 'https://dl-server.hagicode.com/0.2.14/hagicode-0.2.14-osx-x64-nort.zip');
  assert.equal(plan.dlcs['turbo-engine']['osx-arm64'].url, 'https://dl-dlc.hagicode.com/turbo-engine/0.2.14/hagicode-dlc-turbo-engine-0.2.14-osx-arm64-nort.zip');
  await assert.rejects(assertPlanDownloadable(plan, async () => ({ ok: false, status: 404 })), /not downloadable \(404\)/);
  await assert.rejects(createPlan({ platforms: 'win-x64' }), /Unsupported platform/);
  await assert.rejects(createPlan({ releaseTag: 'latest' }), /v1\.2\.3/);
});

async function zip(directory, name, files) {
  const root = path.join(directory, name.replace('.zip', ''));
  for (const [relative, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, relative)), { recursive: true });
    await writeFile(path.join(root, relative), content);
  }
  await runCommand('zip', ['-qr', path.join(directory, name), '.'], { cwd: root, stdio: 'pipe' });
  return { name, url: path.join(directory, name) };
}

test('the Server payload and the DLC are staged into the Desktop injection root', async (t) => {
  const directory = await temp(t);
  const server = await zip(directory, 'server.zip', { 'manifest.json': '{}', 'lib/PCode.Web.dll': 'a', 'lib/PCode.Web.runtimeconfig.json': '{}', 'lib/PCode.Web.deps.json': '{}' });
  const dlc = await zip(directory, 'dlc.zip', {
    'dlc.json': JSON.stringify({ dlcId: 'pcode.turbo-engine', version: '0.2.14', entryAssembly: 'Turbo.dll', supportedRuntimes: ['osx-arm64-nort'] }),
    'manifest.files.json': JSON.stringify({ files: [{ path: 'Turbo.dll' }] }),
    'Turbo.dll': 'b'
  });
  const plan = { server: { version: '0.2.14', assetsByPlatform: { 'osx-arm64': server } }, dlcs: { 'turbo-engine': { 'osx-arm64': dlc } } };
  const injectionRoot = path.join(directory, 'desktop', 'resources', 'portable-fixed', 'current');

  const payload = await stagePayload({ plan, platformId: 'osx-arm64', workDirectory: path.join(directory, 'work'), injectionRoot });
  assert.equal(payload.dlcs[0].dlcId, 'pcode.turbo-engine');
  assert.equal(await readFile(path.join(injectionRoot, 'lib', 'dlcs', 'turbo-engine', 'Turbo.dll'), 'utf8'), 'b');
  assert.match(await readFile(path.join(injectionRoot, 'lib', 'dlcs', 'index.json'), 'utf8'), /pcode\.turbo-engine/);
});

test('dry run lists the Desktop build commands', async (t) => {
  const directory = await temp(t);
  const planPath = await writeJson(path.join(directory, 'plan.json'), await createPlan());
  const result = await buildMacPackage({ planPath, platformId: 'osx-x64', desktopSource: directory, dryRun: true });
  assert.match(result.steps.at(-1), /pnpm run build:mac:x64:dmg$/);
});

test('publishing needs every platform and creates a draft release', async (t) => {
  const directory = await temp(t);
  const plan = await createPlan();
  const planPath = await writeJson(path.join(directory, 'plan.json'), plan);
  const packageDirectory = path.join(directory, 'pkg');
  const outputDirectory = path.join(directory, 'assets');
  await mkdir(packageDirectory);
  await writeFile(path.join(packageDirectory, 'app.dmg'), 'dmg');
  await writeFile(path.join(packageDirectory, 'app.zip'), 'zip');

  const collect = (platformId) => collectReleaseAssets({ plan, platformId, packageDirectory, outputDirectory, payload: {} });
  const metadata = await collect('osx-arm64');
  assert.equal(metadata.assets[0].name, 'hagicode-v1.2.3-osx-arm64-unsigned.dmg');
  assert.equal(metadata.assets[0].sha256.length, 64);
  assert.equal(metadata.assets.length, 1);
  await assert.rejects(publishRelease({ planPath, assetsDirectory: outputDirectory, dryRun: true }), /no packages for osx-x64/);

  await collect('osx-x64');
  const result = await publishRelease({ planPath, assetsDirectory: outputDirectory, dryRun: true });
  assert.match(result.commands[0], /gh release create v1\.2\.3 --draft .*not signed/);
  assert.equal(result.inventory.platforms.length, 2);
});

test('a Server built for another .NET major than Desktop bundles is rejected', async (t) => {
  const directory = await temp(t);
  await writeJson(path.join(directory, 'lib', 'PCode.Web.runtimeconfig.json'), { runtimeOptions: { frameworks: [{ name: 'Microsoft.NETCore.App', version: '10.0.0' }] } });
  const manifest = path.join(directory, 'manifest.yml');
  await writeFile(manifest, '  embeddedRuntime:\n    releaseVersion: 11.0.1\n');
  // A fake git: the earlier manifest does or does not bring the matching runtime.
  const calls = [];
  const keep = async (command, args) => { calls.push(args.slice(-4).join(' ')); };
  await assert.rejects(assertRuntimeCompatible(directory, manifest, keep), /needs \.NET 10 .* bundles \.NET 11/);
  assert.deepEqual(calls, ['checkout 58960a3c^ -- resources/manifest.yml']);
  await assertRuntimeCompatible(directory, manifest, async () => writeFile(manifest, '  embeddedRuntime:\n    releaseVersion: 10.0.13\n'));
});
