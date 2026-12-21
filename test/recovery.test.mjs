import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyRecoveryError, parseStreamOutput } from '../src/agy-cli.mjs';

test('classifyRecoveryError detects rate limits and reset hint', () => {
  const res = classifyRecoveryError(
    '[429]: Free allowance isn\'t available ... (reset after 1m 35s)'
  );
  assert.equal(res.category, 'rate_limit');
  assert.equal(res.retryable, true);
  assert.equal(res.resetMs, 95000);
});

test('classifyRecoveryError detects network failures', () => {
  assert.equal(classifyRecoveryError('fetch failed: ECONNREFUSED').category, 'network');
  assert.equal(classifyRecoveryError('ETIMEDOUT connecting to gateway').category, 'network');
  assert.equal(classifyRecoveryError('progress deadline exceeded').category, 'network');
});

test('classifyRecoveryError detects provider 5xx', () => {
  assert.equal(classifyRecoveryError('request failed (code 503)').category, 'provider');
  assert.equal(classifyRecoveryError('stream error: chunk-parse').category, 'provider');
});

test('classifyRecoveryError detects model_unavailable / auth', () => {
  assert.equal(classifyRecoveryError('403 permission_denied').category, 'model_unavailable');
  assert.equal(classifyRecoveryError('model_not_found').category, 'model_unavailable');
});

test('parseStreamOutput handles success stream', () => {
  const out = [
    JSON.stringify({ event: 'init', conversation_id: 'abc', init: { model: 'm1' } }),
    JSON.stringify({
      event: 'result',
      result: {
        conversation_id: 'abc',
        status: 'SUCCESS',
        response: 'Done!',
        finished_reason: 'completed',
        duration_seconds: 12.5,
      },
    }),
  ].join('\n');
  const res = parseStreamOutput(out);
  assert.equal(res.ok, true);
  assert.equal(res.conversationId, 'abc');
  assert.equal(res.modelUsed, 'm1');
  assert.equal(res.response, 'Done!');
});

test('parseStreamOutput handles error stream', () => {
  const out = [
    JSON.stringify({ event: 'init', conversation_id: 'abc', init: { model: 'm1' } }),
    'AGY_ERROR: {"short_error":"request failed (code 503)","retryable":true}',
    JSON.stringify({
      event: 'result',
      result: {
        conversation_id: 'abc',
        status: 'ERROR',
        error: 'request failed (code 503)',
        finished_reason: 'error',
      },
    }),
  ].join('\n');
  const res = parseStreamOutput(out);
  assert.equal(res.ok, false);
  assert.match(res.error, /503/);
  assert.equal(res.conversationId, 'abc');
});
