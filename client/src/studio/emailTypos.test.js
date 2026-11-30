import test from 'node:test';
import assert from 'node:assert/strict';
import { emailTypoFix } from './emailTypos.js';

test('emailTypoFix corrects common Gmail slips', () => {
  assert.equal(emailTypoFix('Tan.Ah@gmial.com'), 'tan.ah@gmail.com');
  assert.equal(emailTypoFix(' someone@gmail.co '), 'someone@gmail.com');
  assert.equal(emailTypoFix('a@gamil.com'), 'a@gmail.com');
});

test('emailTypoFix leaves good or unknown addresses alone', () => {
  assert.equal(emailTypoFix('someone@gmail.com'), '');
  assert.equal(emailTypoFix('someone@ntu.edu.sg'), '');
  assert.equal(emailTypoFix('not-an-email'), '');
  assert.equal(emailTypoFix(''), '');
});
