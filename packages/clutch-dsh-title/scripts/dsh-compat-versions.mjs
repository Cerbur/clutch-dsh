import semver from 'semver';
import manifest from '../package.json' with { type: 'json' };

const minimum = semver.minVersion(manifest.peerDependencies['@deepseek-ai/dsh-session']);
const prerelease = /^\d+\.\d+\.\d+-(?:rc|alpha)\.\d+$/;

function eligible(version) {
  return prerelease.test(version) && semver.valid(version) && semver.gte(version, minimum);
}

export function selectCompatVersions({ versions, tags = '' } = {}) {
  const candidates =
    versions === undefined
      ? tags
          .split(/\r?\n/)
          .filter((tag) => tag.startsWith('dsh-v'))
          .map((tag) => tag.slice(5))
          .filter(eligible)
      : versions.split(',').map((version) => version.trim());
  const selected = [...new Set(candidates)];
  if (!selected.length || !selected.every(eligible)) {
    throw new Error(
      `Pass --dsh-source /path/to/deepseek-harness or --versions <exact-rc-or-alpha-version>[,...] (>=${minimum})`,
    );
  }
  return selected;
}
