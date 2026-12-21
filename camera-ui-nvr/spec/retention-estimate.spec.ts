import assert from 'node:assert/strict';
import { ArchiveSample } from '../src/retention-estimate.js';
import { forecast } from '../src/assistant.js';
import type { StorageStats } from '../src/types.js';

const DAY = 86_400_000_000;
const GB = 1024 ** 3;
const now = Date.UTC(2026, 11, 21, 17) * 1000;
const stats: StorageStats = {
  diskTotalGB: 200, diskUsedGB: 192, diskFreeGB: 8, diskFreePercent: 4, nvrUsedGB: 122, nvrQuotaGB: 0,
  retentionDays: 14, smallVolume: false, paused: false, cameras: {},
};
const sample = new ArchiveSample(now);
for (const date of [0, NaN, now+DAY]) sample.add(date, 50*GB);
sample.add(now - DAY/2, 20 * GB);
assert.equal(sample.estimate(stats, 5), undefined, 'only a partial day');
sample.add(now - DAY, 10 * GB);
sample.add(now - 1.5*DAY, 10 * GB);
sample.add(now - 2.25*DAY, 82 * GB);
const cap = sample.estimate(stats, 5)!;
assert.deepEqual(cap, {sampleDays: 2,writingGBPerDay:20,reservePercent:5,archiveRoomGB:120,requiredGB:280,shortfallGB:160,daysOfSpace:6,archiveDays:6,limitedBy:'disk'});
assert.equal(sample.estimate({...stats, nvrQuotaGB:100},5)?.limitedBy,'quota');
assert.equal(sample.estimate({...stats, nvrQuotaGB:100},5)?.archiveDays,5);
assert.equal(sample.estimate({...stats, retentionDays:6},5)?.limitedBy,'retention');
assert.equal(sample.estimate({...stats, retentionDays:2},5)?.archiveDays,2);
assert.equal(forecast({...stats, capacity:cap},5).shortfallGB,160);
assert.equal(forecast({...stats, sampleDays:0},5).archiveDays,undefined);
const quiet = new ArchiveSample(now);
quiet.add(now-20*DAY,GB);
assert.equal(quiet.days,7);
assert.equal(quiet.estimate(stats,5),undefined, 'no recent recording');
quiet.add(now-2,7*GB);
assert.equal(quiet.estimate(stats,5)?.writingGBPerDay,1);
console.log('Archive capacity: full rolling days, disk reserve, quota, retention, insufficient and stale history OK');
