import { readFileSync } from 'node:fs';

export const PACKAGE_CONFIG = JSON.parse(readFileSync(new URL('../../config/mac-package.json', import.meta.url), 'utf8'));
export const DEFAULT_PLATFORMS = Object.keys(PACKAGE_CONFIG.platforms);

export function getPlatformConfig(platformId) {
  const platform = PACKAGE_CONFIG.platforms[String(platformId).toLowerCase()];
  if (!platform) {
    throw new Error(`Unsupported platform: ${platformId}. Supported: ${DEFAULT_PLATFORMS.join(', ')}`);
  }
  return platform;
}

export function normalizePlatforms(value) {
  const requested = String(value ?? '').split(/[\s,]+/).map((entry) => entry.toLowerCase()).filter(Boolean);
  requested.forEach(getPlatformConfig);
  return requested.length ? [...new Set(requested)] : [...DEFAULT_PLATFORMS];
}

export function stripGitRef(value) {
  return String(value).replace(/^refs\/tags\//, '').trim();
}

export function normalizeGitTag(value) {
  const normalized = stripGitRef(value).replace(/^v/i, '');
  if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(normalized)) {
    throw new Error(`Release tags must look like v1.2.3, got ${JSON.stringify(value)}.`);
  }
  return `v${normalized}`;
}

function matchArchive(assets, platformId, label, extraFilter = () => true) {
  const { runtimeKey } = getPlatformConfig(platformId);
  const [match] = assets
    .filter((asset) => {
      const name = asset.name.toLowerCase();
      return name.includes(runtimeKey) && (name.endsWith('.zip') || name.endsWith('.tar.gz')) && extraFilter(`${name} ${asset.path ?? ''}`);
    })
    .sort((left, right) => left.name.localeCompare(right.name));
  if (!match) {
    throw new Error(`Missing ${label} asset for ${platformId}: expected an archive containing ${runtimeKey}.`);
  }
  return match;
}

export function matchServerAssetForPlatform(assets, platformId) {
  return matchArchive(assets, platformId, 'Server');
}

export function matchDlcAssetForPlatform(assets, platformId, { directoryId } = {}) {
  return matchArchive(assets, platformId, 'DLC', (searchable) => !directoryId || searchable.includes(directoryId));
}

// Desktop is built from source; its index only supplies version metadata.
export function matchDesktopAssetForPlatform() {
  return null;
}
