import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evaluatePresentation, normalizeExpected, presentationDigest } from '../../scripts/check-credential-presentation.mjs';

const addr = byte => '0x' + byte.repeat(20);
const expected = normalizeExpected({
  contract: addr('11'), registry: addr('22'), verifier: addr('33'),
  holder: addr('44'), issuer: addr('55'), chainId: 61997, requestId: 'onboarding-1',
});
const immutable = {
  contract: expected.contract, registry: expected.registry, verifier: expected.verifier,
  holder: expected.holder, issuer: expected.issuer, chain_id: 61997, request_id: 'onboarding-1',
  domain: 'orivex.credential-presentation.v1', created_at: 19, expires_at: 50,
  receipt: { proof_id: 6, proof_hash: 'a'.repeat(64), task_id: 'révision 🌱', presented_at: 20 },
};
const record = { ...immutable, status: 'PRESENTED', effective_status: 'PRESENTED', receipt_hash: presentationDigest(immutable) };

test('accepts the exact finalized receipt scoped to the verifier', () => {
  assert.deepEqual(evaluatePresentation(expected, record, 21), {
    verified: true, receiptHash: record.receipt_hash, proofId: 6, proofHash: 'a'.repeat(64), expiresAt: 50,
  });
});

for (const field of ['contract', 'registry', 'verifier', 'holder', 'issuer', 'request_id', 'chain_id', 'domain']) {
  test(`checks trusted scope field ${field}`, () => {
    assert.equal(evaluatePresentation(expected, { ...record, [field]: 'different' }, 21).reason, 'SCOPE_MISMATCH');
  });
}

test('a receipt rewritten to select another task does not verify', () => {
  assert.equal(evaluatePresentation(expected, { ...record, receipt: { ...record.receipt, task_id: 'other' } }, 21).reason,
    'INVALID_RECEIPT');
});

test('a consumer can pin the exact proof hash', () => {
  assert.equal(evaluatePresentation({ ...expected, proofHash: 'b'.repeat(64) }, record, 21).reason, 'PROOF_MISMATCH');
});

test('missing, open, canceled, withdrawn and expired requests are ineligible', () => {
  assert.equal(evaluatePresentation(expected, null, 21).reason, 'REQUEST_NOT_FOUND');
  for (const state of ['OPEN', 'CANCELED', 'WITHDRAWN']) {
    assert.equal(evaluatePresentation(expected, { ...record, status: state, effective_status: state }, 21).reason, 'CONSENT_NOT_ACTIVE');
  }
  assert.equal(evaluatePresentation(expected, record, 50).reason, 'EXPIRED');
  assert.equal(evaluatePresentation(expected, { ...record, effective_status: 'EXPIRED' }, 21).reason, 'EXPIRED');
});

test('malformed addresses, IDs, and the wrong chain fail configuration validation', () => {
  for (const invalid of [{ holder: '0x123' }, { requestId: '../../' }, { chainId: 61999 }]) {
    assert.throws(() => normalizeExpected({ ...expected, ...invalid }));
  }
});
