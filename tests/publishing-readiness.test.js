'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { checkFFmpeg, runFFmpeg } = require('../utils/ffmpeg');
const { PublishingSchedulingAgent } = require('../agents/publishing-scheduling-agent');
const { REQUIRED_READINESS_CHECKS } = require('../utils/production-readiness-service');

const freshPassedRun = (overrides = {}) => ({
  status: 'passed',
  completed_at: new Date().toISOString(),
  checks: REQUIRED_READINESS_CHECKS.map(id => ({ id, status: 'passed' })),
  ...overrides
});

function makeAgent(getLatestReadinessRun) {
  let uploadCalls = 0;
  let scheduleUpdates = 0;
  const db = {
    getLatestReadinessRun,
    getProductionBundle: async () => null,
    getLatestScheduleEntry: async () => null,
    updateScheduleEntry: async () => { scheduleUpdates += 1; }
  };
  const agent = new PublishingSchedulingAgent(db, {});
  agent.logger = { info() {}, warn() {}, error() {}, success() {} };
  agent.youtube = {
    videos: {
      insert: async () => {
        uploadCalls += 1;
        return { data: { id: 'unexpected-upload' } };
      }
    }
  };
  agent.isNarrationReady = async () => true;
  const harness = {
    agent,
    get uploadCalls() { return uploadCalls; },
    get scheduleUpdates() { return scheduleUpdates; },
    _incrementUploadCalls() { uploadCalls += 1; }
  };
  return harness;
}

function isReadinessBlocked(error) {
  return error.status === 409 && error.code === 'READINESS_BLOCKED';
}

function makeScheduledEntry(productionId = 'production-happy-path') {
  return {
    id: `schedule-${productionId}`,
    productionId,
    title: 'Offline readiness test',
    publishTime: new Date(Date.now() - 60_000).toISOString(),
    status: 'scheduled',
    metadata: {
      seo: {
        title: 'Offline readiness test',
        description: 'A mocked upload test.',
        tags: ['test', 'offline', 'readiness'],
        categoryId: '22',
        defaultLanguage: 'en'
      },
      video: { path: 'mock-video.mp4' },
      audio: {
        intentionalSilence: true,
        silenceReason: 'No narration required for test.',
        silenceConfirmedAt: 'test'
      }
    }
  };
}

test('direct publishing fails closed when readiness evidence is missing', async () => {
  const harness = makeAgent(async () => null);
  await assert.rejects(harness.agent.publishContent('production-1'), isReadinessBlocked);
  assert.equal(harness.uploadCalls, 0);
});

test('direct publishing rejects warning and incomplete readiness runs', async () => {
  const warningRun = { ...freshPassedRun(), status: 'warning' };
  const incompleteRun = {
    ...freshPassedRun(),
    checks: freshPassedRun().checks.slice(0, -1)
  };
  for (const run of [warningRun, incompleteRun]) {
    const harness = makeAgent(async () => run);
    await assert.rejects(harness.agent.publishContent('production-1'), isReadinessBlocked);
    assert.equal(harness.uploadCalls, 0);
  }
});

test('publishing fails closed when readiness storage is unavailable', async () => {
  const harness = makeAgent(async () => { throw new Error('database unavailable'); });
  await assert.rejects(harness.agent.publishContent('production-1'), isReadinessBlocked);
  assert.equal(harness.uploadCalls, 0);
});

test('direct upload method cannot bypass the publisher readiness gate', async () => {
  const harness = makeAgent(async () => null);
  await assert.rejects(
    harness.agent.uploadToYouTube({ metadata: { seo: {}, video: { path: 'unused.mp4' } } }),
    isReadinessBlocked
  );
  assert.equal(harness.uploadCalls, 0);
});

test('immediate emergency publish uses the readiness gate', async () => {
  const harness = makeAgent(async () => ({ ...freshPassedRun(), status: 'unverified' }));
  await assert.rejects(harness.agent.emergencyPublish('production-1'), isReadinessBlocked);
  assert.equal(harness.uploadCalls, 0);
});

test('scheduled queue leaves an item scheduled when readiness blocks publishing', async () => {
  const harness = makeAgent(async () => null);
  const entry = {
    id: 'schedule-1',
    productionId: 'production-1',
    title: 'Test item',
    status: 'scheduled',
    publishTime: new Date(Date.now() - 60_000).toISOString()
  };
  harness.agent.publishQueue = [entry];
  const processed = await harness.agent.processPublishQueue();
  assert.equal(processed, 1);
  assert.equal(entry.status, 'scheduled');
  assert.equal(harness.scheduleUpdates, 0);
  assert.equal(harness.uploadCalls, 0);
});

test('publishing fails closed when readiness storage method is missing', async () => {
  const harness = makeAgent(undefined);
  await assert.rejects(harness.agent.publishContent('production-1'), isReadinessBlocked);
  assert.equal(harness.uploadCalls, 0);
});

test('fresh complete readiness evidence passes the publisher gate', async () => {
  const harness = makeAgent(async () => freshPassedRun());
  await assert.rejects(
    harness.agent.publishContent('missing-production'),
    error => error.message === 'Content not found in queue: missing-production'
  );
  assert.equal(harness.uploadCalls, 0);
});

test('stale readiness evidence blocks publishing', async () => {
  const staleRun = freshPassedRun({
    completed_at: new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString()
  });
  const harness = makeAgent(async () => staleRun);
  await assert.rejects(harness.agent.publishContent('production-stale'), isReadinessBlocked);
  assert.equal(harness.uploadCalls, 0);
});

test('future readiness timestamp blocks publishing', async () => {
  const futureRun = freshPassedRun({
    completed_at: new Date(Date.now() + 60_000).toISOString()
  });
  const harness = makeAgent(async () => futureRun);
  await assert.rejects(harness.agent.publishContent('production-future'), isReadinessBlocked);
  assert.equal(harness.uploadCalls, 0);
});

test('duplicate readiness check IDs block publishing', async () => {
  const duplicateRun = freshPassedRun();
  duplicateRun.checks[1] = { ...duplicateRun.checks[0] };
  const harness = makeAgent(async () => duplicateRun);
  await assert.rejects(
    harness.agent.publishContent('production-duplicate-check'),
    isReadinessBlocked
  );
  assert.equal(harness.uploadCalls, 0);
});

test('valid readiness completes a mocked offline upload and publishes the schedule entry', async () => {
  const harness = makeAgent(async () => freshPassedRun());
  const entry = makeScheduledEntry();
  let videoStreamPath = null;
  harness.agent.getVideoStream = async videoPath => {
    videoStreamPath = videoPath;
    return { mockedStream: true };
  };
  harness.agent.youtube.videos.insert = async request => {
    uploadCallsIncrement();
    assert.equal(request.part, 'snippet,status');
    assert.deepEqual(request.media.body, { mockedStream: true });
    return { data: { id: 'offline-video-123' } };
  };
  function uploadCallsIncrement() {
    // Count through the public mock call counter below.
    harness._incrementUploadCalls();
  }
  harness.agent.publishQueue = [entry];
  const published = await harness.agent.publishContent(entry.productionId, { publishNow: true });
  assert.equal(videoStreamPath, 'mock-video.mp4');
  assert.equal(harness.uploadCalls, 1);
  assert.equal(published.status, 'published');
  assert.equal(published.youtubeId, 'offline-video-123');
  assert.equal(published.youtubeUrl, 'https://www.youtube.com/watch?v=offline-video-123');
  assert.ok(Number.isFinite(Date.parse(published.publishedAt)));
  assert.equal(harness.scheduleUpdates, 3);
  assert.equal(harness.agent.publishQueue.length, 0);
});

test('upload outcome unknown moves the schedule entry to reconciliation_required', async () => {
  const harness = makeAgent(async () => freshPassedRun());
  const entry = makeScheduledEntry('production-unknown-outcome');
  harness.agent.getVideoStream = async () => ({ mockedStream: true });
  harness.agent.youtube.videos.insert = async () => {
    harness._incrementUploadCalls();
    const error = new Error('simulated upstream failure');
    error.status = 503;
    throw error;
  };
  harness.agent.publishQueue = [entry];
  await assert.rejects(
    harness.agent.publishContent(entry.productionId, { publishNow: true }),
    error => error.code === 'UPLOAD_OUTCOME_UNKNOWN' && error.status === 409
  );
  assert.equal(harness.uploadCalls, 1);
  assert.equal(entry.uploadAttempted, true);
  assert.equal(entry.status, 'reconciliation_required');
  assert.equal(harness.agent.publishQueue.length, 1);
});

test('video resolution failure occurs before upload attempt and marks the entry failed', async () => {
  const harness = makeAgent(async () => freshPassedRun());
  const entry = makeScheduledEntry('production-missing-video');
  harness.agent.getVideoStream = async () => {
    throw new Error('video file not found — refusing to upload placeholder');
  };
  harness.agent.publishQueue = [entry];
  await assert.rejects(
    harness.agent.publishContent(entry.productionId, { publishNow: true }),
    /video file not found/
  );
  assert.equal(harness.uploadCalls, 0);
  assert.equal(entry.uploadAttempted, undefined);
  assert.equal(entry.status, 'failed');
  assert.equal(harness.agent.publishQueue.length, 1);
});

// Offline integration tests for the real FFmpeg video decode guard.
test('getVideoStream accepts a real decodable MP4', async t => {
  if (!(await checkFFmpeg())) {
    t.skip('FFmpeg is unavailable in this environment');
    return;
  }

  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'p0b-valid-mp4-'));

  try {
    const videoPath = path.join(tempDir, 'valid-video.mp4');

    await runFFmpeg([
      '-y',
      '-v', 'error',
      '-f', 'lavfi',
      '-i', 'testsrc=size=640x360:rate=15:duration=2',
      '-an',
      '-c:v', 'mpeg4',
      '-q:v', '2',
      '-pix_fmt', 'yuv420p',
      '-movflags', '+faststart',
      videoPath
    ]);

    const stats = await fs.stat(videoPath);
    assert.ok(stats.isFile());
    assert.ok(stats.size > 1000, `Expected MP4 larger than 1000 bytes, got ${stats.size}`);

    const agent = new PublishingSchedulingAgent({}, {});
    const stream = await agent.getVideoStream(videoPath);

    assert.equal(typeof stream.pipe, 'function');

    let streamedBytes = 0;
    for await (const chunk of stream) {
      streamedBytes += chunk.length;
    }

    assert.equal(streamedBytes, stats.size);
    assert.ok(streamedBytes > 1000);
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

test('getVideoStream rejects a corrupt MP4 even when its extension and size look valid', async t => {
  if (!(await checkFFmpeg())) {
    t.skip('FFmpeg is unavailable in this environment');
    return;
  }

  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'p0b-corrupt-mp4-'));

  try {
    const corruptPath = path.join(tempDir, 'corrupt-video.mp4');

    await fs.writeFile(corruptPath, Buffer.alloc(4096, 0x41));

    const stats = await fs.stat(corruptPath);
    assert.ok(stats.isFile());
    assert.ok(stats.size > 1000);
    assert.equal(path.extname(corruptPath).toLowerCase(), '.mp4');

    const agent = new PublishingSchedulingAgent({}, {});

    await assert.rejects(
      agent.getVideoStream(corruptPath),
      /refusing to upload/
    );
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});
