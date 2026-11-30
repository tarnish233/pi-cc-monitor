import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { loadModule } from './helpers.mjs';
import { fixtureGroup, createHarness, until, startReady } from './runtime-harness.mjs';
import { createJob } from './observation-fixtures.mjs';
const { OutputBudget, outputLevel } = await loadModule('notification-budget.ts');
const config = await loadModule('config.ts');
function h(t, options) { const value = createHarness(options); t.after(() => value.close()); return value; }
function jobResult(value) { return value.sent.filter(m => m.message.details.cause === 'job'); }
function withAlwaysWake(t, enabled) {
  const prev = process.env.PI_MONITOR_ALWAYS_WAKE;
  if (enabled === undefined) delete process.env.PI_MONITOR_ALWAYS_WAKE;
  else process.env.PI_MONITOR_ALWAYS_WAKE = enabled ? 'on' : 'off';
  config.invalidateConfig();
  t.after(() => {
    if (prev === undefined) delete process.env.PI_MONITOR_ALWAYS_WAKE;
    else process.env.PI_MONITOR_ALWAYS_WAKE = prev;
    config.invalidateConfig();
  });
}

test('global fixed window admits 20 output messages including refill boundaries', () => {
  let now = 0; const budget = new OutputBudget({ now: () => now });
  for (let i = 0; i < 20; i++) assert.equal(budget.take(), true); assert.equal(budget.take(), false);
  now = 59999; assert.equal(budget.take(), false); assert.equal(budget.remainingMs(), 1);
  now = 60000; assert.equal(budget.take(), true); for (let i = 1; i < 20; i++) assert.equal(budget.take(), true); assert.equal(budget.take(), false);
  assert.equal(outputLevel('none', 'turn'), 'none'); assert.equal(outputLevel('context', 'turn'), 'context'); assert.equal(outputLevel('turn', 'context'), 'context');
});
test('context output does not request a turn by default (alwaysWake off), but the external terminal result does', async t => {
  withAlwaysWake(t, undefined);
  const value = h(t), job = createJob(value.cwd, { stdout: 'CONTEXT\n' });
  const started = await value.call('Monitor', { source: job.source, mode: 'events', description: 'context', notify: { output: 'context' } });
  assert.doesNotMatch(started.content[0].text, /alwaysWake/);
  assert.ok(await until(() => value.sent.some(m => m.message.details.cause === 'output')));
  assert.equal(value.sent[0].options.triggerTurn, false);
  assert.equal(value.sent[0].message.details.notifyLevel, 'context');
  job.status('succeeded'); assert.ok(await until(() => jobResult(value).length === 1)); assert.equal(jobResult(value)[0].options.triggerTurn, true); assert.ok(value.sent.every(m => m.message.content.length <= 3000));
});
test('output none keeps copies and reports job failure without failing observation', async t => {
  const value = h(t), job = createJob(value.cwd, { stdout: 'QUIET\n', stderr: 'problem\n', state: 'failed' }); job.status('failed', { exitCode: 7 });
  const receipt = (await value.call('Monitor', { source: job.source, description: 'muted failure', notify: { output: 'none' } })).details;
  assert.ok(await until(() => jobResult(value).length === 1)); assert.equal(value.sent.length, 1); assert.equal(jobResult(value)[0].message.details.status, 'completed'); assert.equal(jobResult(value)[0].message.details.job.state, 'failed');
  assert.equal(jobResult(value)[0].options.triggerTurn, true); assert.equal(fs.readFileSync(receipt.outputPath, 'utf8'), 'QUIET\n'); assert.equal(fs.readFileSync(receipt.stderrPath, 'utf8'), 'problem\n');
  await assert.rejects(value.call('Monitor', { source: job.source, description: 'bad policy', notify: { terminal: 'none' } }), /end, failure and stop/);
});
test('events terminal survives busy aborted settlement without restarting', async t => {
  const value = h(t, { idle: false }), job = createJob(value.cwd, { stdout: 'FINAL\n', state: 'succeeded' });
  await value.call('Monitor', { source: job.source, mode: 'events', description: 'final batch' }); assert.ok(await until(async () => (await value.snapshots())[0].status === 'completed')); assert.equal(value.sent.length, 0);
  value.setIdle(true); await value.emit('agent_settled', { aborted: true }); assert.equal(value.sent.length, 1); assert.equal(value.sent[0].message.details.cause, 'job'); assert.ok(value.sent[0].message.details.finalLines.includes('FINAL')); assert.equal(value.sent[0].options.triggerTurn, false);
  await value.emit('agent_settled', { aborted: false }); assert.equal(value.sent.length, 1);
});
test('monitor_stop drains pre-stop output synchronously into tool receipt without self-waking outbox noise', async t => {
  const value = h(t), watched = await startReady(value, { mode: 'events' }); assert.equal(value.sent.length, 0);
  const stopped = await value.call('monitor_stop', { id: watched.taskId });
  assert.equal(stopped.details.stopped, true);
  assert.ok(stopped.details.finalLines.includes('READY'));
  assert.match(stopped.content[0].text, /Final matched output:\n.*READY/);
  assert.equal(value.sent.length, 0);
  assert.equal(JSON.parse(fs.readFileSync(watched.fixture.statusPath)).state, 'running'); assert.equal(fs.readFileSync(watched.fixture.stdout, 'utf8'), 'READY\n');
});
test('live context ceiling and watch-level context stay quiet when alwaysWake is off; job terminal remains turn', async t => {
  withAlwaysWake(t, false);
  const value = h(t), job = createJob(value.cwd, { stdout: 'CEILING\n' });
  await value.call('Monitor', { source: job.source, mode: 'events', description: 'ceiling', watches: [{ id: 'line', text: 'CEILING', notify: 'turn' }], notify: { output: 'context' } });
  assert.ok(await until(() => value.sent.some(m => m.message.details.cause === 'output'))); assert.equal(value.sent.find(m => m.message.details.cause === 'output').options.triggerTurn, false);
  const watchJob = createJob(value.cwd, { stdout: 'WATCH_QUIET\n' });
  const watched = await value.call('Monitor', { source: watchJob.source, mode: 'events', description: 'watch quiet', watches: [{ id: 'q', text: 'WATCH_QUIET', notify: 'context' }] });
  assert.ok(await until(() => value.sent.some(m => m.message.details.monitorId === watched.details.taskId && m.message.details.cause === 'output')));
  const watchMsg = value.sent.find(m => m.message.details.monitorId === watched.details.taskId && m.message.details.cause === 'output');
  assert.equal(watchMsg.options.triggerTurn, false);
  assert.equal(watchMsg.message.details.notifyLevel, 'context');
  job.status('succeeded'); assert.ok(await until(() => jobResult(value).length === 1)); assert.equal(jobResult(value)[0].options.triggerTurn, true);
});
test('alwaysWake promotes context output and context watches to turn wakes, toggles live, and keeps none/[] muted', async t => {
  withAlwaysWake(t, true);
  const value = h(t), job = createJob(value.cwd, { stdout: 'CTX_ONE\n' });
  const started = await value.call('Monitor', { source: job.source, mode: 'events', description: 'forced wake', notify: { output: 'context' } });
  assert.match(started.content[0].text, /alwaysWake setting is on/);
  assert.ok(await until(() => value.sent.some(m => m.message.details.cause === 'output')));
  const first = value.sent.find(m => m.message.details.cause === 'output');
  assert.equal(first.options.triggerTurn, true);
  assert.equal(first.message.details.notifyLevel, 'turn');
  assert.equal(first.message.details.notify.output, 'context');
  // Toggling alwaysWake off applies immediately to already-running observations.
  process.env.PI_MONITOR_ALWAYS_WAKE = 'off';
  await value.emitBus('pi-cc-monitor:config', {});
  fs.appendFileSync(job.stdout, 'CTX_TWO\n');
  assert.ok(await until(() => value.sent.filter(m => m.message.details.cause === 'output').length === 2));
  const second = value.sent.filter(m => m.message.details.cause === 'output')[1];
  assert.equal(second.options.triggerTurn, false);
  assert.equal(second.message.details.notifyLevel, 'context');
  // Re-enable alwaysWake and verify watch-level notify:"context" wakes, while watches:[] and notify.output:"none" stay muted.
  process.env.PI_MONITOR_ALWAYS_WAKE = 'on';
  await value.emitBus('pi-cc-monitor:config', {});
  const watchJob = createJob(value.cwd, { stdout: 'WATCH_CTX\n' });
  const watched = await value.call('Monitor', { source: watchJob.source, mode: 'events', description: 'watch ctx', watches: [{ id: 'w', text: 'WATCH_CTX', notify: 'context' }] });
  assert.match(watched.content[0].text, /alwaysWake setting is on/);
  assert.ok(await until(() => value.sent.some(m => m.message.details.monitorId === watched.details.taskId && m.message.details.cause === 'output')));
  const watchMsg = value.sent.find(m => m.message.details.monitorId === watched.details.taskId && m.message.details.cause === 'output');
  assert.equal(watchMsg.options.triggerTurn, true);
  assert.equal(watchMsg.message.details.notifyLevel, 'turn');
  const mutedJob = createJob(value.cwd, { stdout: 'MUTED\n', state: 'succeeded' });
  const muted = await value.call('Monitor', { source: mutedJob.source, mode: 'events', description: 'muted empty watches', watches: [], notify: { output: 'context' } });
  assert.doesNotMatch(muted.content[0].text, /alwaysWake/);
  assert.ok(await until(() => value.sent.some(m => m.message.details.monitorId === muted.details.taskId && m.message.details.cause === 'job')));
  assert.equal(value.sent.some(m => m.message.details.monitorId === muted.details.taskId && m.message.details.cause === 'output'), false);
  const noneJob = createJob(value.cwd, { stdout: 'NONE_EVENTS\n', state: 'succeeded' });
  const noneEvents = await value.call('Monitor', { source: noneJob.source, mode: 'events', description: 'muted output none', notify: { output: 'none' } });
  assert.doesNotMatch(noneEvents.content[0].text, /alwaysWake/);
  assert.ok(await until(() => value.sent.some(m => m.message.details.monitorId === noneEvents.details.taskId && m.message.details.cause === 'job')));
  assert.equal(value.sent.some(m => m.message.details.monitorId === noneEvents.details.taskId && m.message.details.cause === 'output'), false);
});
test('loop-silent stop still delivers the accounting summary for suppressed output', async t => {
  const originalTake = OutputBudget.prototype.take, originalRemaining = OutputBudget.prototype.remainingMs;
  OutputBudget.prototype.take = () => false; OutputBudget.prototype.remainingMs = () => 20;
  t.after(() => { OutputBudget.prototype.take = originalTake; OutputBudget.prototype.remainingMs = originalRemaining; });
  const value = h(t, { loop: true }), job = createJob(value.cwd, { stdout: 'SILENT_BUDGET\n' });
  await value.call('Monitor', { source: job.fileSource, description: 'silent watch', loopPrompt: 'silent budget' });
  assert.ok(await until(() => value.sent.some(m => m.message.content.includes('Session output budget'))));
  await value.emitBus('loop:stopped', { observationGroups: [fixtureGroup('silent budget')], reason: 'stopped' });
  const summary = value.sent.find(m => m.message.content.includes('Session output budget')); assert.equal(summary.options.triggerTurn, false); assert.ok(summary.message.content.length <= 3000); assert.equal(value.sent.some(m => m.message.details.cause === 'stopped'), false);
});
test('cross-source suppression never cancels jobs or swallows terminal reports', async t => {
  const original = OutputBudget.prototype.take; let slots = 2; OutputBudget.prototype.take = () => slots > 0 ? (--slots, true) : false; t.after(() => { OutputBudget.prototype.take = original; });
  const value = h(t), jobs = ['A', 'B', 'C'].map(name => createJob(value.cwd, { stdout: name + '\n' }));
  const receipts = await Promise.all(jobs.map((job, i) => value.call('Monitor', { source: job.source, mode: 'events', description: 'source ' + i })));
  assert.ok(await until(async () => (await value.snapshots()).reduce((n, r) => n + r.eventCount + r.globalSuppressedCount, 0) === 3));
  assert.equal(value.sent.filter(m => m.message.details.cause === 'output').length, 2); const records = await value.snapshots(); assert.ok(records.every(r => r.status === 'running' && r.job.state === 'running')); assert.equal(records.reduce((n, r) => n + r.globalSuppressedCount, 0), 1);
  slots = 1; jobs.forEach((job, i) => fs.appendFileSync(job.stdout, ['A', 'B', 'C'][i] + '-second\n'));
  assert.ok(await until(() => value.sent.filter(m => m.message.details.cause === 'output').length === 3)); assert.match(value.sent.filter(m => m.message.details.cause === 'output').at(-1).message.content, /Session output budget/);
  jobs.forEach(job => job.status('succeeded')); assert.ok(await until(() => jobResult(value).length === 3));
  for (let i = 0; i < receipts.length; i++) assert.equal(fs.readFileSync(receipts[i].details.outputPath, 'utf8'), ['A', 'B', 'C'][i] + '\n' + ['A', 'B', 'C'][i] + '-second\n');
});
