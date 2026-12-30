import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createEndpoint } from './voice-endpoint.ts';

const FRAME = 512;
const frameOf = (amplitude: number) =>
  Float32Array.from({ length: FRAME }, (_, i) => amplitude * Math.sin((2 * Math.PI * 220 * i) / 16000));

/** Pushes `seconds` of a tone and returns the index of the frame that ended the capture, or -1. */
function feed(endpoint: ReturnType<typeof createEndpoint>, parts: [number, number][]) {
  let index = 0;
  for (const [amplitude, seconds] of parts) {
    for (let n = 0; n < Math.round((seconds * 16000) / FRAME); n++, index++)
      if (endpoint.push(frameOf(amplitude))) return index;
  }
  return -1;
}

void test('one phrase followed by silence ends the capture about a second later', () => {
  const end = feed(createEndpoint(), [
    [0.002, 0.5],
    [0.1, 1.5],
    [0.002, 2],
  ]);
  const seconds = (end * FRAME) / 16000;
  assert.ok(seconds > 2.9 && seconds < 3.2, `ended at ${seconds} s`);
});

void test('quiet speech over a quiet room still ends the capture', () => {
  assert.notEqual(
    feed(createEndpoint(), [
      [0.0008, 0.5],
      [0.02, 1],
      [0.0008, 1.5],
    ]),
    -1,
  );
});

void test('room noise alone never ends the capture', () => {
  assert.equal(feed(createEndpoint(), [[0.003, 10]]), -1);
});

void test('a short click is not a request', () => {
  assert.equal(
    feed(createEndpoint(), [
      [0.002, 0.5],
      [0.2, 0.1],
      [0.002, 3],
    ]),
    -1,
  );
});

void test('a pause shorter than the silence window does not end a request', () => {
  assert.equal(
    feed(createEndpoint(), [
      [0.002, 0.5],
      [0.1, 1],
      [0.002, 0.6],
      [0.1, 1],
    ]),
    -1,
  );
});

void test('heard tells a capture with speech from silence', () => {
  const silent = createEndpoint();
  feed(silent, [[0.002, 3]]);
  assert.equal(silent.heard(), false);
  const spoken = createEndpoint();
  feed(spoken, [
    [0.002, 0.5],
    [0.05, 0.8],
  ]);
  assert.equal(spoken.heard(), true);
});

void test('speech as weak as the desk webcam mic (about 0.002 RMS) over a near-silent room ends the capture', () => {
  // amplitude is a sine peak: RMS = amplitude / sqrt(2)
  const end = feed(createEndpoint(), [
    [0.0002, 0.5],
    [0.003, 1],
    [0.0002, 2],
  ]);
  const seconds = (end * FRAME) / 16000;
  assert.ok(seconds > 2.4 && seconds < 2.7, `ended at ${seconds} s`);
});

void test('level reports normalized RMS from 0 to 1 computed alongside endpointing', () => {
  const endpoint = createEndpoint();
  assert.equal(endpoint.level(), 0);
  endpoint.push(frameOf(0));
  assert.equal(endpoint.level(), 0);
  endpoint.push(frameOf(0.0002));
  const quiet = endpoint.level();
  endpoint.push(frameOf(0.003));
  const speech = endpoint.level();
  endpoint.push(frameOf(0.5));
  const loud = endpoint.level();
  assert.ok(quiet > 0 && quiet < 0.05, `quiet level was ${quiet}`);
  assert.ok(speech > quiet && speech < 0.5, `speech level was ${speech}`);
  assert.equal(loud, 1);
});
