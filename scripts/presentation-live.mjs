import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createAccount, createClient } from 'genlayer-js';
import { studioDevnet } from 'genlayer-js/chains';
import { TransactionHashVariant } from 'genlayer-js/types';
import { getAddress } from 'viem';
import { evaluatePresentation, normalizeExpected } from './check-credential-presentation.mjs';

const chainId = 61997;
const prior = JSON.parse(await readFile('deployments/portable-board-studio-next.json', 'utf8'));
const path = 'deployments/presentation-studio-next.json';
const source = (await readFile('contracts/OrivexCredentialPresentation.py', 'utf8')).replaceAll('\r\n', '\n');
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const rpc = createClient({ chain: studioDevnet });
const read = (address, functionName, args = []) => rpc.readContract({
  address, functionName, args, transactionHashVariant: TransactionHashVariant.LATEST_FINAL,
});
const readJson = async (...args) => JSON.parse(String(await read(...args)));
const save = (file, value) => writeFile(file, JSON.stringify(value, null, 2) + '\n');
const seconds = () => Math.floor(Date.now() / 1000);

function finalized(receipt) {
  assert.equal(receipt.statusName, 'FINALIZED');
  assert.equal(receipt.result_name ?? receipt.resultName, 'MAJORITY_AGREE');
  assert.notEqual(receipt.leader_only, true);
  assert.equal(receipt.txExecutionResultName, 'FINISHED_WITH_RETURN');
}

async function check(record) {
  const config = normalizeExpected(record.config);
  const contract = getAddress(config.contract);
  const registry = getAddress(config.registry);
  assert.equal(registry, getAddress(prior.address));
  assert.equal(record.sourceSha256, sha(source));
  assert.equal(sha(await rpc.getContractCode(contract)), record.sourceSha256);
  assert.equal(getAddress(await read(contract, 'registry_address')), registry);
  assert.equal(typeof config.proofHash, 'string');
  assert.equal(record.active.effective_status, 'PRESENTED');
  const active = evaluatePresentation(config, record.active, record.active.receipt.presented_at);
  assert.equal(active.verified, true);
  assert.deepEqual(active, record.activeCheck);
  const current = await readJson(contract, 'get_request', [getAddress(config.verifier), config.requestId]);
  assert.equal(current.status, 'WITHDRAWN');
  assert.equal(current.receipt_hash, active.receiptHash);
  assert.ok(current.withdrawn_at >= record.active.receipt.presented_at);
  assert.deepEqual(current, record.withdrawn);
  assert.equal(evaluatePresentation(config, current, current.withdrawn_at).reason, 'CONSENT_NOT_ACTIVE');
  const proof = await readJson(registry, 'get_proof', [active.proofId]);
  assert.equal(proof.status, 'SUCCESS');
  assert.equal(proof.proof_hash, active.proofHash);
  assert.equal(proof.submitter.toLowerCase(), config.holder);
  assert.equal(proof.requester.toLowerCase(), config.issuer);
  assert.equal(Number(await read(registry, 'get_credential', [getAddress(config.holder), proof.task_id])), active.proofId);
  const actors = { deploy: config.verifier, createTask: config.issuer, submitProof: config.holder,
    verifyProof: config.holder, openRequest: config.verifier, present: config.holder, withdraw: config.holder };
  assert.equal(new Set(Object.values(record.transactions)).size, Object.keys(actors).length);
  for (const [name, actor] of Object.entries(actors)) {
    const receipt = await rpc.getTransaction({ hash: record.transactions[name] });
    finalized(receipt);
    assert.equal(receipt.from_address.toLowerCase(), actor);
    if (name === 'deploy') {
      assert.equal(getAddress(receipt.data?.contract_address ?? receipt.txDataDecoded?.contractAddress), contract);
    } else {
      const target = ['createTask', 'submitProof', 'verifyProof'].includes(name) ? registry : contract;
      assert.equal(getAddress(receipt.to_address), target);
    }
  }
  console.log(JSON.stringify({ contract, registry, active: active.verified,
    currentStatus: current.status, receiptHash: current.receipt_hash, finalizedTransactions: 7 }));
}

async function demo() {
  const registry = getAddress(prior.address);
  const policy = prior.smoke.proof;
  const evidence = await fetch(policy.evidence_url, { signal: AbortSignal.timeout(20000) });
  assert.ok(evidence.ok);
  assert.equal(sha(Buffer.from(await evidence.arrayBuffer())), policy.evidence_sha256);

  const id = 'demo-' + randomBytes(8).toString('hex');
  const journal = 'artifacts/presentation-' + id + '.json';
  await mkdir('artifacts', { recursive: true });
  const issuer = createAccount(), holder = createAccount(), verifier = createAccount();
  const issuerClient = createClient({ chain: studioDevnet, account: issuer });
  const holderClient = createClient({ chain: studioDevnet, account: holder });
  const verifierClient = createClient({ chain: studioDevnet, account: verifier });
  for (const account of [issuer, holder, verifier]) {
    await rpc.request({ method: 'sim_fundAccount', params: [account.address, 1_000_000_000_000_000_000] });
  }
  const record = { sourceSha256: sha(source), transactions: {} };
  const quote = await rpc.estimateTransactionFees({ leaderTimeunitsAllocation: 100n, validatorTimeunitsAllocation: 200n,
    rotations: [3n], appealRounds: 0n, totalMessageFees: 0n });
  assert.ok(quote.feeValue <= 110_000_000_000_000_000n);
  const fees = { distribution: quote.distribution, feeValue: quote.feeValue };

  async function step(name, submit) {
    const hash = await submit();
    record.transactions[name] = hash;
    await save(journal, record);
    console.log(JSON.stringify({ name, hash, journal }));
    const receipt = await rpc.waitForTransactionReceipt({ hash, waitUntil: 'finalized',
      fullTransaction: true, retries: 110, interval: 3000 });
    finalized(receipt);
    console.log(name + ' finalized');
    return receipt;
  }
  const write = (name, client, address, functionName, args) => step(name, () =>
    client.writeContract({ address, functionName, args, fees, value: 0n, leaderOnly: false }));

  const deployment = await step('deploy', () => verifierClient.deployContract({
    code: Buffer.from(source), args: [registry], fees, leaderOnly: false,
  }));
  const contract = getAddress(deployment.data?.contract_address ?? deployment.txDataDecoded?.contractAddress);
  assert.equal(sha(await rpc.getContractCode(contract)), record.sourceSha256);
  assert.equal(getAddress(await read(contract, 'registry_address')), registry);

  const task = 'orivex:presentation:' + id;
  await write('createTask', issuerClient, registry, 'create_task', [task, holder.address, policy.claim, policy.criterion]);
  await write('submitProof', holderClient, registry, 'submit_proof', [task, task, policy.evidence_url, policy.evidence_sha256]);
  const proofId = Number(await read(registry, 'get_proof_id', [holder.address, task]));
  assert.ok(Number.isSafeInteger(proofId) && proofId > 0);
  await write('verifyProof', holderClient, registry, 'verify_proof', [proofId]);
  const proof = await readJson(registry, 'get_proof', [proofId]);
  assert.equal(proof.status, 'SUCCESS');
  assert.equal(Number(await read(registry, 'get_credential', [holder.address, task])), proofId);

  record.config = { chainId, contract, registry, verifier: verifier.address,
    holder: holder.address, issuer: issuer.address, requestId: id, proofHash: proof.proof_hash };
  const config = normalizeExpected(record.config);
  await write('openRequest', verifierClient, contract, 'open_request', [id, holder.address, issuer.address, seconds() + 7 * 86400]);
  const readRequest = () => readJson(contract, 'get_request', [verifier.address, id]);
  assert.equal(evaluatePresentation(config, await readRequest(), seconds()).reason, 'CONSENT_NOT_ACTIVE');
  await write('present', holderClient, contract, 'present', [verifier.address, id, proofId]);
  record.active = await readRequest();
  record.activeCheck = evaluatePresentation(config, record.active, seconds());
  assert.equal(record.activeCheck.verified, true);
  assert.equal(record.activeCheck.proofId, proofId);
  await save(journal, record);

  await write('withdraw', holderClient, contract, 'withdraw', [verifier.address, id]);
  record.withdrawn = await readRequest();
  assert.equal(evaluatePresentation(config, record.withdrawn, seconds()).reason, 'CONSENT_NOT_ACTIVE');
  assert.equal(record.withdrawn.receipt_hash, record.active.receipt_hash);
  record.checkedAt = new Date().toISOString();
  await save(journal, record);
  await check(record);
  await save(path, record);
}

assert.equal(Number(await rpc.getChainId()), chainId);
assert.equal(sha(await rpc.getContractCode(prior.address)), prior.sourceSha256);
const [mode, input] = process.argv.slice(2);
if (mode === '--check') await check(JSON.parse(await readFile(input ?? path, 'utf8')));
else if (mode === '--write-demo' && input === undefined) await demo();
else throw new Error('Use --check or --write-demo on Studio Next (61997).');
