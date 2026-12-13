// Build only from our checkout containing cmd/vion-camera. The regular
// server go2rtc is neither modified nor a build dependency at runtime.
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';

const source = [process.env.VION_GO2RTC_SRC, '../../platform/go2rtc'].find(
  (path) => path && existsSync(resolve(path, 'cmd/vion-camera/main.go')),
);
if (!source) throw new Error('Set VION_GO2RTC_SRC to the VION go2rtc checkout with cmd/vion-camera.');
mkdirSync('binary', { recursive: true });
const platforms = { linux: 'linux', win32: 'windows', darwin: 'darwin' };
for (const [platform, goos] of Object.entries(platforms)) {
  for (const [arch, goarch] of [
    ['x64', 'amd64'],
    ['arm64', 'arm64'],
  ]) {
    const name = platform + '-' + arch + (platform === 'win32' ? '.exe' : '');
    execFileSync('go', ['build', '-trimpath', '-buildvcs=false', '-ldflags=-s -w', '-o', resolve('binary', name), './cmd/vion-camera'], {
      cwd: source,
      stdio: 'inherit',
      env: { ...process.env, GOOS: goos, GOARCH: goarch, CGO_ENABLED: '0' },
    });
    console.log(name);
  }
}
copyFileSync(resolve(source, 'LICENSE'), 'binary/go2rtc-LICENSE');
copyFileSync(resolve(source, 'pkg/easy4ip/LICENSE'), 'binary/easy4ip-LICENSE');
