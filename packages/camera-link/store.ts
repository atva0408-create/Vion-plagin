import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';

import { LinkError } from './bridge.js';

import type { Connection } from './bridge.js';

export interface Channel {
  channel: number;
  name: string;
  sub: boolean;
  model: string;
}
export interface Profile {
  id: string;
  connection: Connection;
  channels: Channel[];
}

/** Private plugin data. DeviceStorage.getConfig returns even hidden values to
 * the settings API. Keep passwords out of that object and out of server backups.
 * This protects a copied data file, not access to the whole NVR account. */
export class Connections {
  private readonly dir: string;
  constructor(storage: string) {
    this.dir = join(storage, 'camera-access');
  }

  private key(create: boolean): Buffer {
    const keyFile = join(this.dir, 'key');
    if (create && !existsSync(keyFile)) {
      mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      writeFileSync(join(this.dir, '.backupignore'), '', { mode: 0o600 });
      writeFileSync(keyFile, randomBytes(32), { flag: 'wx', mode: 0o600 });
    }
    return readFileSync(keyFile);
  }

  load(): Profile[] {
    try {
      const file = join(this.dir, 'profiles');
      if (!existsSync(file)) return [];
      const data = readFileSync(file);
      const decipher = createDecipheriv('aes-256-gcm', this.key(false), data.subarray(0, 12));
      decipher.setAuthTag(data.subarray(12, 28));
      const profiles = JSON.parse(Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString()) as Profile[];
      if (!Array.isArray(profiles)) throw new LinkError('storage');
      return profiles;
    } catch {
      throw new LinkError('storage');
    }
  }

  save(profiles: Profile[]): Profile[] {
    const temp = join(this.dir, randomBytes(12).toString('hex'));
    try {
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', this.key(true), iv);
      const data = Buffer.concat([cipher.update(JSON.stringify(profiles)), cipher.final()]);
      writeFileSync(temp, Buffer.concat([iv, cipher.getAuthTag(), data]), { mode: 0o600, flag: 'wx', flush: true });
      renameSync(temp, join(this.dir, 'profiles'));
      return this.load();
    } catch {
      rmSync(temp, { force: true });
      throw new LinkError('storage');
    }
  }
}
