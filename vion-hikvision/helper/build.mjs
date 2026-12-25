// Builds the helper for every platform of the plugin and collects the licences of what is inside.
import { execFileSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const cwd = dirname(fileURLToPath(import.meta.url));
const binary = join(cwd, '..', 'binary');
const go = (args, env = {}) =>
  execFileSync('go', args, { cwd, env: { ...process.env, CGO_ENABLED: '0', ...env }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });

mkdirSync(binary, { recursive: true });
for (const [platform, GOOS] of Object.entries({ linux: 'linux', win32: 'windows', darwin: 'darwin' })) {
  for (const [arch, GOARCH] of Object.entries({ x64: 'amd64', arm64: 'arm64' })) {
    const name = platform + '-' + arch + (platform === 'win32' ? '.exe' : '');
    // no build id: it depends on the line endings of the sources, and the files must come out the same everywhere
    go(['build', '-trimpath', '-buildvcs=false', '-ldflags=-s -w -buildid=', '-o', join(binary, name), '.'], { GOOS, GOARCH });
    console.log(name);
  }
}

const parts = [['Go, https://go.dev', join(go(['env', 'GOROOT']).trim(), 'LICENSE')]];
const modules = go(['list', '-deps', '-f', '{{with .Module}}{{if not .Main}}{{.Path}} {{.Version}}\t{{.Dir}}{{end}}{{end}}', '.']);
for (const line of [...new Set(modules.split('\n').filter(Boolean))].sort()) {
  const [name, folder] = line.trim().split('\t');
  const file = readdirSync(folder).find((entry) => /^(licen[cs]e|copying)/i.test(entry));
  if (!file) throw new Error('No licence in ' + name);
  parts.push([name, join(folder, file)]);
}
parts.push(['go2rtc, pkg/ezviz', join(cwd, 'hik', 'LICENSE-go2rtc')], ['pyezvizapi', join(cwd, 'hik', 'LICENSE-pyezvizapi')]);
const text = parts.map(([name, file]) => name + '\n\n' + readFileSync(file, 'utf8').replaceAll('\r\n', '\n').trim()).join('\n\n' + '-'.repeat(80) + '\n\n');
writeFileSync(join(binary, 'LICENSES'), text + '\n');
