import assert from 'node:assert/strict';
import { test } from 'node:test';
import { TRPCClientError } from '@trpc/client';
import { shouldToastQueryError } from './query-error.ts';

const answered = (code: string, httpStatus: number, reason?: string) =>
  new TRPCClientError('server text', {
    result: { error: { message: 'x', code: -32000, data: { code, httpStatus, reason } } },
  });
const failure = answered('INTERNAL_SERVER_ERROR', 500);
const silent = { hasData: false, failures: 1, meta: undefined };

void test('a failed first load that nobody shows gets the toast', () => {
  assert.equal(shouldToastQueryError(failure, silent), true);
  assert.equal(shouldToastQueryError(answered('NOT_FOUND', 404), silent), true);
  assert.equal(shouldToastQueryError(failure, { hasData: false, failures: 1, meta: { inlineError: false } }), true);
});

void test('a refresh that fails over data already on screen stays quiet', () => {
  assert.equal(shouldToastQueryError(failure, { hasData: true, failures: 1, meta: undefined }), false);
});

void test('a query whose component shows the error opts out', () => {
  assert.equal(shouldToastQueryError(failure, { hasData: false, failures: 1, meta: { inlineError: true } }), false);
});

void test('the PC being off, a device without rights and a lost connection already have their own screen', () => {
  assert.equal(shouldToastQueryError(answered('PRECONDITION_FAILED', 412, 'peer_offline'), silent), false);
  assert.equal(shouldToastQueryError(answered('UNAUTHORIZED', 401), silent), false);
  assert.equal(shouldToastQueryError(answered('FORBIDDEN', 403), silent), false);
  // No answer from the server at all: the connection banner covers it.
  assert.equal(shouldToastQueryError(new TRPCClientError('fetch failed'), silent), false);
});

void test('a query that keeps failing at every poll is announced once', () => {
  assert.equal(shouldToastQueryError(failure, { ...silent, failures: 2 }), false);
});
