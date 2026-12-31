import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { mergeIndex, publishR2 } from '../scripts/publish-r2.mjs';

const env = { R2_ENDPOINT: 'https://r2.test', R2_BUCKET: 'mac', R2_ACCESS_KEY: 'k', R2_SECRET_KEY: 's', R2_PUBLIC_BASE_URL: 'https://dl-mac.test/' };

async function fixture(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'r2-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const inventoryPath = path.join(directory, 'release-inventory.json');
  await writeFile(inventoryPath, JSON.stringify({ releaseTag: 'v0.2.0', serverVersion: '0.2.14', platforms: [{ assets: [{ name: 'a.dmg', size: 1, sha256: 'x' }] }] }));
  return { inventoryPath, assetsDirectory: directory, repository: 'HagiCode-org/mac_packer' };
}

const published = async () => ({ code: 0, stdout: '{"isDraft":false}', stderr: '' });

// Records the aws calls; `previous` is the index already in the bucket.
function fakeAws(previous) {
  const calls = [];
  const uploaded = {};
  const run = async (command, args) => {
    calls.push(args.slice(0, 4).join(' '));
    if (args[0] === 's3api') return { stdout: previous ? '{"Contents":[{"Key":"index.json"}]}' : '{}' };
    if (args[2].startsWith('s3://')) await writeFile(args[3], JSON.stringify(previous));
    else if (args[3].endsWith('/index.json')) uploaded.index = JSON.parse(await readFile(args[2], 'utf8'));
    return { stdout: '' };
  };
  return { calls, uploaded, run };
}

test('R2 is skipped without secrets and for a draft release', async (t) => {
  const options = await fixture(t);
  assert.match((await publishR2({ ...options, env: {} })).skipped, /R2_BUCKET/);
  const run = async () => assert.fail('nothing may be uploaded');
  const draft = await publishR2({ ...options, env, run, runResult: async () => ({ code: 0, stdout: '{"isDraft":true}' }) });
  assert.match(draft.skipped, /draft/);
});

test('the packages are uploaded before an index that keeps the older releases', async (t) => {
  const aws = fakeAws({ versions: [{ version: 'v0.1.0', assets: [] }] });
  await publishR2({ ...(await fixture(t)), env, run: aws.run, runResult: published });
  assert.deepEqual(aws.uploaded.index.versions.map((entry) => entry.version), ['v0.2.0', 'v0.1.0']);
  assert.equal(aws.uploaded.index.channels.stable.latest, 'v0.2.0');
  const [asset] = aws.uploaded.index.versions[0].assets;
  assert.equal(asset.directUrl, 'https://dl-mac.test/v0.2.0/a.dmg');
  assert.equal(asset.downloadSources[1].url, 'https://github.com/HagiCode-org/mac_packer/releases/download/v0.2.0/a.dmg');
  assert.match(aws.calls.at(-1), /index\.json/);
});

test('a failed read of the bucket publishes nothing', async (t) => {
  const run = async () => { throw new Error('access denied'); };
  await assert.rejects(publishR2({ ...(await fixture(t)), env, run, runResult: published }), /access denied/);
});

test('versions sort by number and prereleases are not stable', () => {
  const index = ['v0.9.0', 'v0.10.0-beta.1', 'v0.10.0', 'v0.2.0'].reduce((all, version) => mergeIndex(all, { version }, new Date()), null);
  assert.deepEqual(index.versions.map((entry) => entry.version), ['v0.10.0', 'v0.10.0-beta.1', 'v0.9.0', 'v0.2.0']);
  assert.equal(index.channels.stable.latest, 'v0.10.0');
});
