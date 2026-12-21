import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { loadModule } from './helpers.mjs';
const { MONITOR_DESCRIPTION: description, MONITOR_PROMPT_GUIDELINES: guidelines, MONITOR_TIMEOUTS: deadlines, JOB_RECORDER: recorderPath } = await loadModule('prompts.ts');
const { MonitorParameters } = await loadModule('tool-schema.ts');

test('metadata directs business execution to native runners and names the bundled recorder', () => {
  assert.equal(guidelines.length, 2, 'only minimal high-salience implicit triggers belong in static guidelines');
  assert.ok(guidelines.every(rule => rule.includes('Monitor')));
  assert.match(description.split('\n')[0], /supplied source; no Bash preflight/);
  assert.match(description, /never starts, cancels, restarts/);
  assert.match(description, /external runner/);
  assert.match(description, /do not auto-install/i);
  const recorder = /python3 (\S+\/examples\/job-wrapper\.py)/.exec(description)?.[1];
  assert.ok(recorder, 'the description names the bundled recorder');
  assert.equal(recorder, recorderPath);
  assert.ok(fs.existsSync(recorderPath), `${recorderPath} ships with the package`);
  assert.match(description, /job\.json/);
  assert.match(description, /stable project storage/);
});
test('pre-call mode, waiting and update contracts remain concise and intact', () => {
  assert.deepEqual(deadlines, { events: { defaultMs: 300000, maxMs: 3600000 }, completion: { defaultMs: 1800000, maxMs: 7200000 } });
  assert.match(description, /never open a second `completion` monitor/);
  assert.match(description, /never a job verdict/);
  assert.match(description, /reconnect rather than resubmitting/i);
  assert.match(description, /observation receipt/i);
  assert.match(description, /never poll, sleep/i);
  assert.match(description, /action=update/);
});
test('Monitor static tool metadata stays within a minimalist Pi token budget', () => {
  const paramsJson = JSON.stringify(MonitorParameters);
  const guidelinesText = guidelines.join('\n');
  assert.ok(description.length <= 1650, `MONITOR_DESCRIPTION too large: ${description.length} chars`);
  assert.ok(paramsJson.length <= 2400, `MonitorParameters too large: ${paramsJson.length} chars`);
  assert.ok(guidelinesText.length <= 620, `MONITOR_PROMPT_GUIDELINES too large: ${guidelinesText.length} chars`);
  assert.ok(description.length + paramsJson.length <= 3950, `combined Monitor definition too large: ${description.length + paramsJson.length} chars`);
});
