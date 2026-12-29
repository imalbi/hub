import assert from 'node:assert/strict';
import { test } from 'node:test';
import { TRPCClientError } from '@trpc/client';
import { shouldToastMutationError, shouldToastQueryError } from './query-error.ts';

const answered = (code: string, httpStatus: number, reason?: string, path?: string) =>
  new TRPCClientError('server text', {
    result: { error: { message: 'x', code: -32000, data: { code, httpStatus, reason, path } } },
  });
const failure = answered('INTERNAL_SERVER_ERROR', 500);
const silent = { hasData: false, failures: 1, meta: undefined, isOn: () => true };

void test('a failed first load that nobody shows gets the toast', () => {
  assert.equal(shouldToastQueryError(failure, silent), true);
  assert.equal(shouldToastQueryError(answered('NOT_FOUND', 404), silent), true);
  assert.equal(shouldToastQueryError(failure, { ...silent, meta: { inlineError: false } }), true);
});

void test('a refresh that fails over data already on screen stays quiet', () => {
  assert.equal(shouldToastQueryError(failure, { ...silent, hasData: true }), false);
});

void test('a query whose component shows the error opts out', () => {
  assert.equal(shouldToastQueryError(failure, { ...silent, meta: { inlineError: true } }), false);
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

void test('a procedure missing because its module is off is not an error, any other failure of it is', () => {
  const off = { ...silent, isOn: (name: string) => name !== 'hello' };
  assert.equal(shouldToastQueryError(answered('NOT_FOUND', 404, undefined, 'hello.getRecord'), off), false);
  assert.equal(shouldToastQueryError(answered('NOT_FOUND', 404, undefined, 'files.get'), off), true);
  assert.equal(shouldToastQueryError(answered('INTERNAL_SERVER_ERROR', 500, undefined, 'hello.getRecord'), off), true);
});

const silentMutation = { meta: undefined, hasOnError: false };

void test('a failed mutation nobody handles gets the toast, including a transport error', () => {
  assert.equal(shouldToastMutationError(failure, silentMutation), true);
  assert.equal(shouldToastMutationError(answered('BAD_REQUEST', 400), silentMutation), true);
  assert.equal(shouldToastMutationError(answered('NOT_FOUND', 404), silentMutation), true);
  assert.equal(shouldToastMutationError(new TRPCClientError('fetch failed'), silentMutation), true);
  assert.equal(shouldToastMutationError(failure, { ...silentMutation, meta: { inlineError: false } }), true);
});

void test('a mutation that opts out or passes onError stays quiet', () => {
  assert.equal(shouldToastMutationError(failure, { ...silentMutation, meta: { inlineError: true } }), false);
  assert.equal(shouldToastMutationError(failure, { ...silentMutation, hasOnError: true }), false);
});

void test('the PC being off and a device without rights stay quiet for mutations too', () => {
  assert.equal(shouldToastMutationError(answered('PRECONDITION_FAILED', 412, 'peer_offline'), silentMutation), false);
  assert.equal(shouldToastMutationError(answered('UNAUTHORIZED', 401), silentMutation), false);
  assert.equal(shouldToastMutationError(answered('FORBIDDEN', 403), silentMutation), false);
});
