import assert from 'node:assert/strict';
import { test } from 'node:test';
import { daysRuleLabel } from './rule-label.ts';

void test('monthly and yearly rules are said in Italian, weekly and cycle ones have no label', () => {
  assert.equal(daysRuleLabel([{ monthDay: 5 }]), 'Ogni mese, il 5');
  assert.equal(daysRuleLabel([{ monthDay: 1 }]), 'Ogni mese, il 1°');
  assert.equal(daysRuleLabel([{ month: 3, monthDay: 3 }]), 'Ogni anno, il 3 marzo');
  assert.equal(daysRuleLabel([{ month: 3, monthDay: 8 }]), "Ogni anno, l'8 marzo");
  assert.equal(daysRuleLabel([{ weekday: 1 }]), null);
  assert.equal(daysRuleLabel(undefined), null);
});
