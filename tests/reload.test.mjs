import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import { loadModule } from './helpers.mjs';
import { createJob } from './observation-fixtures.mjs';
import { createHarness, until } from './runtime-harness.mjs';

const { ObservationLog } = await loadModule('observation-log.ts');
const { withinReload } = await loadModule('reload-handoff.ts');
const ready = async predicate => assert.ok(await until(predicate), 'reload fixture reached its expected state');
const ownerOf = receipt => path.join(path.dirname(path.dirname(receipt.outputPath)), 'owner.json');
const ownerClosed = receipt => JSON.parse(fs.readFileSync(ownerOf(receipt), 'utf8')).closedAt;
const events = h => h.sent.filter(entry => entry.message.details?.cause === 'output');
const completions = h => h.sent.filter(entry => entry.message.details?.cause === 'job');
const contents = receipt => fs.readFileSync(receipt.outputPath, 'utf8');

function advanceElapsedClock(t) {
  const descriptor = Object.getOwnPropertyDescriptor(performance, 'now'), now = performance.now.bind(performance);
  let advance = 0;
  Object.defineProperty(performance, 'now', { configurable: true, value: () => now() + advance });
  t.after(() => { if (descriptor) Object.defineProperty(performance, 'now', descriptor); else delete performance.now; });
  return ms => { advance += ms; };
}

function fixture(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'monitor-reload-'));
  const hosts = [];
  t.after(async () => {
    try {
      for (const h of hosts.reverse()) await h.emit('session_shutdown', { reason: 'quit' });
    } finally { fs.rmSync(cwd, { recursive: true, force: true }); }
  });
  return async ({ sessionManager, reason = 'startup', ...options } = {}) => {
    const h = createHarness({ cwd, sessionManager, ...options }); hosts.push(h);
    await h.emit('session_start', { reason });
    await h.emit('resources_discover', { reason });
    await new Promise(resolve => setImmediate(resolve));
    return h;
  };
}

async function reload(h, start, between = () => {}) {
  const next = await withinReload(h.ctx.sessionManager, async () => {
    await h.emit('session_shutdown', { reason: 'reload' });
    await between();
    return start({ sessionManager: h.ctx.sessionManager, reason: 'reload' });
  });
  await new Promise(resolve => setImmediate(resolve));
  return next;
}

test('reload follows the original cursor, buffered events, once state, and split UTF-8', async t => {
  const start = fixture(t), old = await start({ idle: false });
  const file = path.join(old.cwd, 'external.log'); fs.writeFileSync(file, 'OLD BASELINE\n');
  const receipt = (await old.call('Monitor', {
    description: 'resume original bytes', source: { kind: 'file', stdout: file, from: 'now' }, persistent: true,
    watches: [{ id: 'once', text: 'ONCE', once: true }, { id: 'split', text: 'resume 🌍' }],
  })).details;
  const prefix = Buffer.concat([Buffer.from('ONCE-before\nresume '), Buffer.from('🌍').subarray(0, 2)]);
  fs.appendFileSync(file, prefix);
  await ready(() => fs.readFileSync(receipt.outputPath).equals(prefix));
  assert.equal(events(old).length, 0, 'busy live output waits outside Pi');

  const next = await reload(old, start, () => {
    assert.equal(ownerClosed(receipt), null, 'copy ownership stays open across handoff');
    fs.appendFileSync(file, Buffer.concat([Buffer.from('🌍').subarray(2), Buffer.from('\nONCE-again\n')]));
  });
  await ready(() => events(next).some(entry => entry.message.content.includes('resume 🌍')));
  assert.equal(contents(receipt), 'ONCE-before\nresume 🌍\nONCE-again\n');
  assert.equal(events(next).filter(entry => entry.message.content.includes('ONCE-before')).length, 1);
  assert.ok(events(next).every(entry => !entry.message.content.includes('ONCE-again')));
  assert.deepEqual(events(old), [], 'no output through the invalidated instance');
  const [record] = await next.snapshots();
  assert.equal(record.id, receipt.taskId);
  assert.equal(record.outputPath, receipt.outputPath);
  assert.equal(record.watches[0].fired, true);
  assert.equal(record.eventCount, 2);
  assert.equal(record.sourceGap, undefined);

  const again = await reload(next, start, () => fs.appendFileSync(file, 'resume 🌍 twice\n'));
  await ready(() => events(again).length === 1);
  assert.equal(events(again)[0].message.details.monitorId, receipt.taskId);
  assert.match(events(again)[0].message.content, /resume 🌍 twice/);
  assert.equal(contents(receipt), 'ONCE-before\nresume 🌍\nONCE-again\nresume 🌍 twice\n');
});

for (const phase of ['in the gap', 'waiting in the outbox', 'still closing']) test(`reload delivers a job finish ${phase} exactly once`, async t => {
  const start = fixture(t), old = await start({ idle: false });
  const job = createJob(old.cwd, { stdout: 'BEFORE\n' });
  const receipt = (await old.call('Monitor', { source: job.source, description: 'observe an existing run', persistent: true })).details;
  await ready(() => contents(receipt).includes('BEFORE'));
  const finish = () => { fs.appendFileSync(job.stdout, 'FINISH\n'); job.status('succeeded'); };
  let next;
  if (phase === 'still closing') {
    const original = ObservationLog.prototype.close;
    let release;
    const held = new Promise(resolve => { release = resolve; });
    ObservationLog.prototype.close = function (...args) { return original.apply(this, args).then(() => held); };
    try {
      finish();
      await ready(async () => (await old.snapshots())[0].status === 'stopping');
      const swapping = reload(old, start);
      release(); next = await swapping;
    } finally { release(); ObservationLog.prototype.close = original; }
  } else if (phase === 'waiting in the outbox') {
    finish();
    await ready(async () => (await old.snapshots())[0].status === 'completed');
    next = await reload(old, start);
  } else next = await reload(old, start, finish);

  await ready(() => completions(next).length === 1);
  assert.equal(completions(old).length, 0);
  const { message, options } = completions(next)[0];
  assert.equal(options.triggerTurn, true);
  assert.equal(message.details.monitorId, receipt.taskId);
  assert.equal(message.details.job.jobId, job.manifest.jobId);
  assert.equal(message.details.job.runId, job.manifest.runId);
  assert.equal(message.details.job.state, 'succeeded');
  assert.equal(message.details.stdoutTail, 'BEFORE\nFINISH');
  const again = await reload(next, start);
  const [record] = await again.snapshots();
  assert.equal(record.id, receipt.taskId);
  assert.equal(record.status, 'completed', 'history is not a restarted watcher');
  assert.equal(record.resourceActive, undefined);
  assert.deepEqual(again.sent, []);
});

test('reconnect does not follow logs or accept status from a replacement run', async t => {
  const start = fixture(t), old = await start();
  const job = createJob(old.cwd, { stdout: 'ORIGINAL\n' });
  const receipt = (await old.call('Monitor', { source: job.source, description: 'immutable attempt', persistent: true })).details;
  await ready(() => contents(receipt) === 'ORIGINAL\n');
  const heldLog = job.stdout + '.old';
  const next = await reload(old, start, () => {
    fs.renameSync(job.stdout, heldLog);
    fs.writeFileSync(job.stdout, 'OTHER RUN\n');
    fs.writeFileSync(job.manifestPath, JSON.stringify({ ...job.manifest, runId: 'different-run' }));
    job.status('succeeded', { runId: 'different-run' });
  });
  await ready(async () => (await next.snapshots())[0].job.state === 'unknown');
  const [unknown] = await next.snapshots();
  assert.equal(unknown.job.runId, job.manifest.runId);
  assert.match(unknown.sourceError, /manifest changed/);
  assert.equal(contents(receipt), 'ORIGINAL\n');
  assert.equal(completions(next).length, 0);
  fs.renameSync(heldLog, job.stdout);
  fs.writeFileSync(job.manifestPath, JSON.stringify(job.manifest));
  fs.appendFileSync(job.stdout, 'ORIGINAL FINISHED\n'); job.status('succeeded');
  await ready(() => completions(next).length === 1);
  assert.equal(contents(receipt), 'ORIGINAL\nORIGINAL FINISHED\n');
});

test('a manifest replaced during log I/O cannot commit the draft bytes or a terminal result', async t => {
  const start = fixture(t), old = await start();
  const job = createJob(old.cwd, { stdout: 'ORIGINAL\n' });
  const receipt = (await old.call('Monitor', { source: job.source, description: 'check identity after reads', persistent: true })).details;
  await ready(() => contents(receipt) === 'ORIGINAL\n');
  const open = fs.promises.open, stored = job.stdout + '.previous';
  let replaced = false;
  try {
    const next = await reload(old, start, () => {
      job.status('succeeded');
      fs.promises.open = async function (file, ...args) {
        if (file === job.stdout && !replaced) {
          replaced = true; // the resumed tick has already checked the original manifest
          fs.renameSync(job.stdout, stored);
          fs.writeFileSync(job.stdout, 'REPLACEMENT STDOUT\n');
          const draft = job.manifestPath + '.fixture';
          fs.writeFileSync(draft, JSON.stringify({ ...job.manifest, runId: 'different-run' }));
          fs.renameSync(draft, job.manifestPath);
        }
        return open.call(this, file, ...args);
      };
    });
    await ready(async () => replaced && (await next.snapshots())[0].job.state === 'unknown');
    assert.equal(contents(receipt), 'ORIGINAL\n');
    assert.equal(completions(next).length, 0);
    fs.renameSync(stored, job.stdout);
    fs.writeFileSync(job.manifestPath, JSON.stringify(job.manifest));
    fs.appendFileSync(job.stdout, 'CORRECT FINAL\n');
    await ready(() => completions(next).length === 1);
    assert.equal(contents(receipt), 'ORIGINAL\nCORRECT FINAL\n');
    assert.doesNotMatch(completions(next)[0].message.content, /REPLACEMENT STDOUT/);
  } finally { fs.promises.open = open; }
});

for (const missing of ['task copy', 'whole copy root']) test(`lost ${missing} does not end an existing job observation`, async t => {
  const start = fixture(t), old = await start();
  const job = createJob(old.cwd, { stdout: 'ORIGINAL\n' });
  const receipt = (await old.call('Monitor', { source: job.source, description: 'job without its local copy', persistent: true })).details;
  await ready(() => contents(receipt) === 'ORIGINAL\n');
  const taskDir = path.dirname(receipt.outputPath), copyRoot = path.dirname(taskDir);
  const next = await reload(old, start, () => {
    fs.rmSync(missing === 'task copy' ? taskDir : copyRoot, { recursive: true, force: true });
  });
  assert.equal((await next.snapshots())[0].status, 'running');
  job.status('succeeded');
  await ready(() => completions(next).length === 1);
  const report = completions(next)[0].message.details;
  assert.equal(report.monitorId, receipt.taskId);
  assert.equal(report.job.state, 'succeeded');
  assert.equal(report.logRemoved, true);
  assert.equal(report.stdoutTail, undefined);
  assert.equal(fs.existsSync(taskDir), false, 'do not write to the invalid old path');
  if (missing === 'whole copy root') {
    const fresh = (await next.call('Monitor', { source: job.fileSource, description: 'new copies still work', persistent: true })).details;
    assert.notEqual(path.dirname(path.dirname(fresh.outputPath)), copyRoot);
    await ready(() => contents(fresh) === 'ORIGINAL\n');
  }
});

test('a verified job result survives an expired reload even while its logs are draining', async t => {
  const start = fixture(t), old = await start(), advance = advanceElapsedClock(t);
  const job = createJob(old.cwd), timeout = 30_000;
  const receipt = (await old.call('Monitor', { source: { ...job.source, from: 'now' }, description: 'finish while draining', timeout_ms: timeout })).details;
  await ready(async () => (await old.snapshots())[0].job.state === 'running');
  fs.appendFileSync(job.stdout, Buffer.alloc(6 * 1024 * 1024, 'x'));
  job.status('succeeded');
  await ready(async () => {
    const [record] = await old.snapshots();
    return record.status === 'running' && record.job.state === 'succeeded';
  });
  const next = await reload(old, start, () => advance(timeout + 100));
  await ready(() => completions(next).length === 1);
  const { message } = completions(next)[0];
  assert.equal(message.details.monitorId, receipt.taskId);
  assert.equal(message.details.job.runId, job.manifest.runId);
  assert.equal(message.details.job.state, 'succeeded');
  assert.equal(message.details.sourceGap, true);
  assert.match(message.content, /deadline before.*log tail could be fully read/);
  assert.equal(next.sent.some(entry => entry.message.details.cause === 'timeout'), false);
  const again = await reload(next, start);
  assert.equal((await again.snapshots())[0].status, 'completed');
  assert.equal(completions(again).length, 0);
});

test('reload can finish a verified result when its status file is no longer available', async t => {
  const start = fixture(t), old = await start();
  const job = createJob(old.cwd);
  const receipt = (await old.call('Monitor', { source: { ...job.source, from: 'now' }, description: 'pinned terminal', persistent: true })).details;
  await ready(async () => (await old.snapshots())[0].job.state === 'running');
  fs.appendFileSync(job.stdout, Buffer.alloc(3 * 1024 * 1024, 'x'));
  fs.appendFileSync(job.stdout, '\nEND OF ORIGINAL RUN\n'); job.status('succeeded');
  await ready(async () => {
    const [record] = await old.snapshots();
    return record.status === 'running' && record.job.state === 'succeeded';
  });
  const next = await reload(old, start, () => fs.unlinkSync(job.statusPath));
  await ready(() => completions(next).length === 1);
  assert.equal(completions(next)[0].message.details.job.state, 'succeeded');
  assert.match(contents(receipt), /END OF ORIGINAL RUN/);
});

test('wall clock rollback does not extend the deadline or reopen an expired reader', async t => {
  const start = fixture(t), old = await start(), advance = advanceElapsedClock(t), file = path.join(old.cwd, 'timeout.log');
  fs.writeFileSync(file, 'FIRST\n');
  const timeout = 1000;
  const receipt = (await old.call('Monitor', {
    source: { kind: 'file', stdout: file }, description: 'fixed deadline', timeout_ms: timeout, notify: { output: 'none' },
  })).details;
  await ready(() => contents(receipt) === 'FIRST\n');
  const now = Date.now;
  try {
    const next = await reload(old, start, () => {
      Date.now = () => now() - 5000;
      advance(timeout + 100);
      fs.appendFileSync(file, 'PAST DEADLINE\n');
    });
    await ready(async () => (await next.snapshots())[0].status === 'timed_out');
    assert.equal(contents(receipt), 'FIRST\n');
    assert.equal(next.sent.filter(entry => entry.message.details?.cause === 'timeout').length, 1);
    assert.equal(old.sent.length, 0);
  } finally { Date.now = now; }
});

test('reload state belongs only to the same manager and only to reload', async t => {
  const start = fixture(t), old = await start(), file = path.join(old.cwd, 'scoped.log');
  fs.writeFileSync(file, 'contents\n');
  const receipt = (await old.call('Monitor', { source: { kind: 'file', stdout: file }, description: 'scoped', persistent: true })).details;
  const sessionManager = old.ctx.sessionManager;
  await withinReload(sessionManager, async () => {
    await old.emit('session_shutdown', { reason: 'reload' });
    const other = await start({ reason: 'reload' });
    assert.deepEqual(await other.snapshots(), [], 'a separate manager in the same project cannot take the handoff');
  });
  assert.notEqual(ownerClosed(receipt), null, 'an unconsumed slot releases its lease at the end of this reload');
  const later = await withinReload(sessionManager, () => start({ sessionManager, reason: 'reload' }));
  assert.deepEqual(await later.snapshots(), [], 'a subsequent reload cannot claim an earlier slot');
});

function fakeSockets(t) {
  const original = globalThis.WebSocket, instances = [];
  globalThis.WebSocket = class extends EventTarget {
    readyState = 1;
    constructor(url) { super(); this.url = url; instances.push(this); }
    frame(data) { this.dispatchEvent(new MessageEvent('message', { data })); }
    finish() { this.readyState = 3; this.dispatchEvent(new Event('close')); }
    close() {
      if (this.readyState === 3) return;
      this.readyState = 2;
      if (!this.held) queueMicrotask(() => { this.dispatchEvent(new Event('error')); this.finish(); });
    }
  };
  t.after(() => { for (const socket of instances) socket.finish(); globalThis.WebSocket = original; });
  return instances;
}

test('WebSocket reload replaces the connection, retains the ID and marks the source gap', async t => {
  const sockets = fakeSockets(t), start = fixture(t), old = await start();
  const receipt = (await old.call('Monitor', {
    source: { kind: 'ws', url: 'ws://example.invalid/test' }, description: 'socket fixture', persistent: true,
    watches: [{ id: 'notice', text: 'READY', once: true }],
  })).details;
  sockets[0].frame('READY BEFORE');
  await ready(() => events(old).length === 1);
  const next = await reload(old, start);
  assert.equal(sockets.length, 2);
  assert.equal(sockets[0].readyState, 3);
  assert.equal(sockets[1].url, sockets[0].url);
  sockets[1].frame('READY AFTER');
  await ready(() => contents(receipt) === 'READY BEFORE\nREADY AFTER\n');
  const [record] = await next.snapshots();
  assert.equal(record.id, receipt.taskId);
  assert.equal(record.sourceGap, true);
  assert.equal(events(next).length, 0, 'once state survived reconnect');
  assert.equal(next.sent.filter(entry => entry.message.details?.cause === 'source_gap').length, 1);
  assert.equal(old.sent.length, 1, 'closing the old connection did not publish an error');
});

test('unconfirmed old cleanup prevents a second connection but not another observer from resuming', async t => {
  const sockets = fakeSockets(t), start = fixture(t), old = await start();
  const monitor = async name => (await old.call('Monitor', {
    source: { kind: 'ws', url: `ws://example.invalid/${name}` }, description: name, persistent: true, notify: { output: 'none' },
  })).details;
  const held = await monitor('held'); sockets[0].held = true;
  const clean = await monitor('clean');
  const next = await reload(old, start);
  assert.equal(sockets.length, 3);
  assert.equal(sockets[2].url, sockets[1].url);
  assert.deepEqual((await next.snapshots()).map(record => record.id), [clean.taskId]);
  await next.emit('session_shutdown', { reason: 'quit' });
  assert.equal(ownerClosed(held), null, 'late old resource still protects its copy directory');
  sockets[0].finish();
  await ready(() => ownerClosed(held) !== null);
});
