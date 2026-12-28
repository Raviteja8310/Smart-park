import test from 'node:test';
import assert from 'node:assert/strict';
import { combineCameraObservations } from '../src/vision/occupancy-aggregation.js';

test('an occupied result from any camera keeps a shared slot occupied', () => {
  assert.equal(combineCameraObservations(['empty', 'occupied']), 'occupied');
});

test('a shared slot is empty only when every current camera reports empty', () => {
  assert.equal(combineCameraObservations(['empty', 'empty']), 'empty');
  assert.equal(combineCameraObservations(['empty', 'unknown']), 'unknown');
});

test('a slot without fresh camera observations remains unknown', () => {
  assert.equal(combineCameraObservations([]), 'unknown');
});