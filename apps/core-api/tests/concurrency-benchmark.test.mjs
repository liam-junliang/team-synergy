import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mixedProfile, recordFrame, recordReleasedMemory, summarizeStreams } from './concurrency-benchmark.mjs';

const inbox = 'event: inbox\ndata: {"unread_count":1}';
const idle = ': keepalive';
const window = { settingAt: 15, unreadAt: 20, clearingAt: 40, clearedAt: 45 };

function stream(target, ...frames) {
  const result = { target, frames: 0 };
  for (const [at, frame] of frames) if (!recordFrame(result, frame, at)) break;
  return result;
}

test('early notifications and keepalives cannot stand in for delivery during the unread window', () => {
  const early = stream(true, [0, idle], [5, inbox], [10, idle], [55, idle]);
  const stats = summarizeStreams([early], window);
  assert.equal(stats.notified, 0);
  assert.equal(stats.resumed, 0);
  assert.equal(stats.invalidFrames, 1);
  assert.equal(stats.mistimedFrames, 1);
  const first = stream(true, [0, inbox]);
  assert.equal(first.frames, 0, 'the first frame must precede the unread update');
  assert.equal(summarizeStreams([first], window).invalidFrames, 1);
});

test('each target needs its own notification and a keepalive after clearing commits', () => {
  const good = stream(true, [0, idle], [20, inbox], [31, inbox], [45, idle]);
  const premature = stream(true, [0, idle], [30, inbox], [44, idle]);
  const missed = stream(true, [0, idle], [50, idle]);
  const stats = summarizeStreams([good, premature, missed], window);
  assert.equal(stats.notified, 2);
  assert.equal(stats.resumed, 1);
  assert.equal(stats.invalidFrames, 0);
  assert.equal(stats.minFollowupFrames, 1);
  assert.equal(stats.followupFrames, 6);
});

test('wrong recipients, malformed frames, and each out-of-window notification count as errors', () => {
  const wrong = stream(false, [0, idle], [25, inbox]);
  const malformed = stream(true, [0, idle], [28, 'event: unknown']);
  const late = stream(true, [0, idle], [25, inbox], [45, inbox], [50, inbox], [60, idle]);
  const stats = summarizeStreams([wrong, malformed, late], window);
  assert.equal(stats.notified, 1);
  assert.equal(stats.resumed, 1);
  assert.equal(stats.invalidFrames, 4);
  assert.equal(stats.mistimedFrames, 2);
});

test('in-flight transitions neither prove delivery nor invalidate an otherwise timely notification', () => {
  const onlyTransitions = stream(true, [0, idle], [15, inbox], [19, inbox], [40, inbox], [44, inbox], [45, idle]);
  const delivered = stream(true, [0, idle], [16, inbox], [20, inbox], [39, inbox], [43, inbox], [46, idle]);
  const outside = stream(true, [0, idle], [14, inbox], [45, inbox], [48, idle]);
  const stats = summarizeStreams([onlyTransitions, delivered, outside], window);
  assert.equal(stats.notified, 1);
  assert.equal(stats.resumed, 1);
  assert.equal(stats.transitionFrames, 6);
  assert.equal(stats.mistimedFrames, 2);
  assert.equal(stats.invalidFrames, 2);
});

test('idle cells retain their original output and count unexpected closes independently', () => {
  const idleClient = stream(false, [0, idle], [1, idle]);
  const dropped = { ...stream(false, [0, idle]), dropped: true };
  assert.deepEqual(summarizeStreams([idleClient, dropped]),
    { dropped: 1, invalidFrames: 0, minFollowupFrames: 0, followupFrames: 1 });
});

test('the extended mixed run gives the client enough time and still tests delivery near the end', () => {
  assert.deepEqual(mixedProfile(), { durationMs: 52_000, unreadDelayMs: 5000, replyTimeoutMs: 120_000 });
  assert.deepEqual(mixedProfile('600'), { durationMs: 600_000, unreadDelayMs: 553_000, replyTimeoutMs: 660_000 });
  assert.equal(mixedProfile('1800').durationMs, 1_800_000);
  for (const invalid of ['51', '0', '-3', '1.5', '1e2', '1801', '']) assert.throws(() => mixedProfile(invalid));
});

test('the slowest gap covers both quiet periods between frames and a silent tail before cancellation', () => {
  const live = stream(true, [0, idle], [25, inbox], [50, idle]);
  const gap = stream(false, [0, idle], [12_001, idle], [13_000, idle]);
  const tail = stream(false, [0, idle], [500, idle]);
  const normal = summarizeStreams([live], window, 70);
  assert.equal(normal.maxFrameGapMs, 25);
  assert.equal(normal.stalled, 0);
  const bad = summarizeStreams([gap, tail], window, 14_000);
  assert.equal(bad.stalled, 2);
  assert.equal(bad.maxFrameGapMs, 13_500);
  assert.equal(bad.dropped, 0);
  assert.equal(summarizeStreams([live], window, 10_050).stalled, 0);
});

test('memory diagnostics never run without an explicit collector and a completed release phase', async () => {
  const noCall = () => assert.fail('normal timing runs must not sample or force collection');
  const timed = { status: 'ok', released: { openSockets: 0 } };
  await recordReleasedMemory(timed, undefined, noCall);
  await recordReleasedMemory({ status: 'ok', server: {} }, noCall, noCall);
  await recordReleasedMemory({ status: 'degraded', released: { busyClients: 1 } }, noCall, noCall);
  assert.deepEqual(timed, { status: 'ok', released: { openSockets: 0 } });
});

test('post-release measurements keep both snapshots in MiB and leave timings unchanged', async () => {
  const events = [];
  const row = { status: 'ok', released: { elapsedMs: 3200, peakRssMiB: 260 } };
  const read = () => {
    const retained = events.includes('collect');
    events.push('sample');
    const mib = 2 ** 20;
    return { rss: 240 * mib, heapTotal: 150 * mib, heapUsed: (retained ? 75.125 : 128) * mib,
      external: 4 * mib, arrayBuffers: mib / 2 };
  };
  await recordReleasedMemory(row, () => events.push('collect'), read);
  assert.deepEqual(events, ['sample', 'collect', 'collect', 'sample']);
  const before = { rss: 240, heapTotal: 150, heapUsed: 128, external: 4, arrayBuffers: 0.5 };
  assert.deepEqual(row.released, { elapsedMs: 3200, peakRssMiB: 260, memoryMiB: {
    before, after: { ...before, heapUsed: 75.13 },
  } });
});
