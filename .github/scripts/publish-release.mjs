// This job receives tarballs, never loads plugin code and never runs package lifecycle scripts.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export function releaseOrder(artifacts, plugin, version) {
  if (!/^(?:camera-ui-[a-z0-9][a-z0-9-]*|vion-hikvision)$/.test(plugin) || !/^\d+\.\d+\.\d+(?:-(alpha|beta)(?:\.[0-9A-Za-z-]+)*)?$/.test(version))
    throw new Error('Invalid release coordinates');
  const mainName = '@vionvision/' + plugin;
  const byName = new Map(artifacts.map((item) => [item.meta.name, item]));
  const main = byName.get(mainName);
  if (!main || byName.size !== artifacts.length) throw new Error('Missing or duplicate package');
  const platforms = Object.entries(main.meta.optionalDependencies ?? {}).filter(([name]) => name.startsWith(mainName + '-'));
  const ordered = platforms.map(([name, v]) => {
    if (v !== version || !/^[a-z0-9][a-z0-9-]*$/.test(name.slice(mainName.length + 1)) || !byName.has(name))
      throw new Error('Missing or invalid platform package');
    return byName.get(name);
  });
  if (ordered.length + 1 !== artifacts.length) throw new Error('Unexpected artifact');
  for (const { meta } of artifacts) {
    if (meta.publishConfig || meta.private || meta.version !== version) throw new Error('Unexpected publish configuration or version');
  }
  return [...ordered, main];
}

async function integrity(file) {
  const hash = createHash('sha512');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return 'sha512-' + hash.digest('base64');
}

async function published(registry, name, version, tag, digest) {
  const response = await fetch(new URL(name.replace('/', '%2f'), registry), {
    redirect: 'error', signal: AbortSignal.timeout(30000),
  });
  if (response.status === 404) return false;
  if (!response.ok) throw new Error('Registry unavailable: ' + response.status);
  const pkg = await response.json();
  const current = pkg['dist-tags']?.[tag];
  if (tag === 'latest' && current && current.localeCompare(version, 'en', { numeric: true }) > 0)
    throw new Error('A newer stable version is already live');
  const entry = pkg.versions?.[version];
  if (!entry) return false;
  if (entry.dist?.integrity !== digest || pkg['dist-tags']?.[tag] !== version)
    throw new Error(name + ' already exists with different bytes or tag. Check the release before retrying.');
  return true;
}

async function run(directory) {
  const { PLUGIN, VERSION, REGISTRY, NODE_AUTH_TOKEN } = process.env;
  const registry = new URL(REGISTRY);
  if (registry.protocol !== 'https:' || registry.username || registry.password || registry.href !== registry.origin + '/')
    throw new Error('Expected an HTTPS registry origin');
  const files = readdirSync(directory, { withFileTypes: true }).map((entry) => {
    if (!entry.isFile() || !/^[a-zA-Z0-9_.-]+\.tgz$/.test(entry.name)) throw new Error('Expected npm tarballs only');
    const file = join(directory, entry.name);
    const meta = JSON.parse(execFileSync('tar', ['-xOzf', file, 'package/package.json'], { encoding: 'utf8' }));
    return { file, meta };
  });
  const ordered = releaseOrder(files, PLUGIN, VERSION);
  const tag = VERSION.split('-')[1]?.split('.')[0] ?? 'latest';
  if (!NODE_AUTH_TOKEN) throw new Error('Set NPM_TOKEN in the release environment.');
  execFileSync('npm', ['whoami', '--registry', registry.href], { stdio: 'pipe' });
  for (const { file, meta } of ordered) {
    const digest = await integrity(file);
    if (!await published(registry, meta.name, VERSION, tag, digest)) {
      execFileSync('npm', ['publish', file, '--ignore-scripts', '--access', 'public', '--tag', tag, '--registry', registry.href], { stdio: 'inherit' });
      if (!await published(registry, meta.name, VERSION, tag, digest)) throw new Error('Registry has no matching version');
    }
    console.log('Verified', meta.name, VERSION, tag, digest);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await run(process.argv[2]);
