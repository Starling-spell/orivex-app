import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createClient } from 'genlayer-js';
import { studioDevnet } from 'genlayer-js/chains';
import { TransactionHashVariant } from 'genlayer-js/types';
import { getAddress } from 'viem';

const domain = 'orivex.credential-presentation.v1';
const sha256 = /^[0-9a-f]{64}$/;
const addressFields = ['contract', 'registry', 'verifier', 'holder', 'issuer'];

export function normalizeExpected(config) {
  if (!config || config.chainId !== studioDevnet.id || typeof config.requestId !== 'string' ||
      !/^[a-z0-9][a-z0-9-]{0,63}$/.test(config.requestId) ||
      (config.proofHash !== undefined && (typeof config.proofHash !== 'string' || !sha256.test(config.proofHash)))) {
    throw new Error('Invalid presentation verification config.');
  }
  const addresses = Object.fromEntries(addressFields.map(field => [field, getAddress(config[field]).toLowerCase()]));
  if (Object.values(addresses).some(value => value === '0x' + '0'.repeat(40)) ||
      addresses.holder === addresses.verifier || addresses.holder === addresses.issuer) {
    throw new Error('Invalid presentation verification addresses.');
  }
  return { ...addresses, chainId: config.chainId, requestId: config.requestId, proofHash: config.proofHash };
}

function sortFields(value) {
  if (Array.isArray(value)) return value.map(sortFields);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, sortFields(value[key])]));
  }
  return value;
}

export function presentationDigest(fields) {
  const canonical = JSON.stringify(sortFields(fields))
    .replace(/[\u007f-\uffff]/g, char => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0'));
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

export function evaluatePresentation(expected, record, now) {
  if (!record) return { verified: false, reason: 'REQUEST_NOT_FOUND' };
  if (record.domain !== domain || record.chain_id !== expected.chainId || record.request_id !== expected.requestId ||
      addressFields.some(field => record[field] !== expected[field])) {
    return { verified: false, reason: 'SCOPE_MISMATCH' };
  }
  if (!Number.isSafeInteger(record.expires_at) || !Number.isSafeInteger(record.created_at) ||
      record.created_at >= record.expires_at) return { verified: false, reason: 'INVALID_EXPIRY' };
  if (now >= record.expires_at || record.effective_status === 'EXPIRED') {
    return { verified: false, reason: 'EXPIRED' };
  }
  if (record.status !== 'PRESENTED' || record.effective_status !== 'PRESENTED') {
    return { verified: false, reason: 'CONSENT_NOT_ACTIVE' };
  }
  const { receipt, receipt_hash: hash, status: _status, effective_status: _effective, ...scope } = record;
  if (!receipt || !Number.isSafeInteger(receipt.proof_id) || receipt.proof_id < 1 ||
      typeof receipt.proof_hash !== 'string' || !sha256.test(receipt.proof_hash) ||
      typeof receipt.task_id !== 'string' || !receipt.task_id ||
      !Number.isSafeInteger(receipt.presented_at) || receipt.presented_at < record.created_at ||
      receipt.presented_at >= record.expires_at || hash !== presentationDigest({ ...scope, receipt })) {
    return { verified: false, reason: 'INVALID_RECEIPT' };
  }
  if (expected.proofHash !== undefined && expected.proofHash !== receipt.proof_hash) {
    return { verified: false, reason: 'PROOF_MISMATCH' };
  }
  return { verified: true, receiptHash: hash, proofId: receipt.proof_id, proofHash: receipt.proof_hash, expiresAt: record.expires_at };
}

async function main() {
  const [configPath, extra] = process.argv.slice(2);
  if (!configPath || extra) {
    console.error('Usage: npm run presentation:check -- <trusted-config.json>');
    return 1;
  }
  try {
    const expected = normalizeExpected(JSON.parse(await readFile(configPath, 'utf8')));
    const rpc = createClient({ chain: studioDevnet });
    if (Number(await rpc.getChainId()) !== expected.chainId) throw new Error('Unexpected chain');
    const raw = await rpc.readContract({
      address: getAddress(expected.contract), functionName: 'get_request',
      args: [getAddress(expected.verifier), expected.requestId],
      transactionHashVariant: TransactionHashVariant.LATEST_FINAL,
    });
    if (typeof raw !== 'string') throw new Error('Unexpected presentation response');
    const result = evaluatePresentation(expected, raw ? JSON.parse(raw) : null, Math.floor(Date.now() / 1000));
    console.log(JSON.stringify({ ...result, contract: expected.contract, requestId: expected.requestId }));
    return result.verified ? 0 : 2;
  } catch {
    console.error('Could not verify the config or read finalized presentation state.');
    return 1;
  }
}

if (import.meta.main) process.exitCode = await main();
