'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { assertReadinessRunReady, REQUIRED_READINESS_CHECKS } = require('../utils/production-readiness-service');

const NOW = new Date('2026-12-12T00:00:00.000Z');
const validRun = () => ({
  status: 'passed',
  completed_at: '2026-12-11T23:00:00.000Z',
  checks: REQUIRED_READINESS_CHECKS.map(id => ({ id, status: 'passed' }))
});

function blocked(run, action = 'test') {
  assert.throws(
    () => assertReadinessRunReady(run, action, NOW),
    error => error.status === 409 && error.code === 'READINESS_BLOCKED'
  );
}

test('fresh complete readiness run passes', () => {
  const run = validRun();
  assert.equal(assertReadinessRunReady(run, 'test', NOW), run);
});

test('missing or non-passed readiness status blocks', () => {
  blocked(null);
  blocked({ ...validRun(), status: 'warning' });
  blocked({ ...validRun(), status: 'unverified' });
  blocked({ ...validRun(), status: 'failed' });
});

test('missing, invalid, future, and stale timestamps block', () => {
  const run = validRun();
  blocked({ ...run, completed_at: undefined });
  blocked({ ...run, completed_at: 'not-a-date' });
  blocked({ ...run, completed_at: '2026-12-12T01:00:00.000Z' });
  blocked({ ...run, completed_at: '2026-12-10T23:00:00.000Z' });
});

test('incomplete or malformed readiness evidence blocks', () => {
  const run = validRun();
  blocked({ ...run, checks: undefined });
  blocked({ ...run, checks: run.checks.slice(0, -1) });
  blocked({ ...run, checks: run.checks.map((check, index) => index === 0 ? { ...check, status: 'skipped' } : check) });
  blocked({ ...run, checks: [...run.checks, run.checks[0]] });
  blocked({ ...run, checks: [...run.checks, { status: 'passed' }] });
});
