# Orivex milestone v3 · Consented credential presentations

The v2 board qualifies a wallet using the count of credentials from one issuer.
An integration onboarding a particular agent may need a specific credential and
a record that the holder chose to present it to that verifier. The presentation
contract binds that choice to one request and lets the holder withdraw it.

## Request and presentation

1. Deploy `contracts/OrivexCredentialPresentation.py` with the trusted Orivex
   evidence registry address on the same chain. The accepted v2 Studio Next
   registry and its historical demo are in the
   [pinned deployment manifest](https://github.com/Starling-spell/orivex-app/blob/76895b1d6a936b8dfc1f4e5ce1114146922964a2/deployments/portable-board-studio-next.json).
2. A verifier calls `open_request(request_id, holder, issuer, expires_at)` with a
   named holder and task issuer. Set the expiry to Unix seconds within the next
   30 days. Request IDs are unique under the verifier's address.
3. The named holder calls `present(verifier, request_id, proof_id)` with the
   credential they choose. The contract reads the proof and issuance index
   from the pinned registry's finalized state. It checks the chain, registry,
   schema, holder, issuer, successful outcome, proof hash and issued credential
   ID. The issuer is the requester who issued the selected task credential.
   On a task claimed using a portable credential, the older qualification
   issuer is a separate field.
4. The verifier reads `get_request(verifier, request_id)` at finalized state.
   It returns a receipt bound to that verifier, holder, issuer, request, expiry
   and exact proof hash. The holder can call `withdraw(verifier, request_id)`
   to end active consent. The verifier can cancel their own unfilled requests.
   Withdrawal preserves the historical receipt and cannot be reversed by
   submitting the proof again. Reusing a proof for a separate verifier requires
   an independent presentation from the holder.

## Check from an integration

Pin the expected identifiers in trusted application configuration. The
read-only checker accepts a JSON file containing `chainId` (61997), `contract`,
`registry`, `verifier`, `holder`, `issuer` and `requestId`. Optionally include
`proofHash` when the consumer expects a particular credential digest.

```sh
npm run presentation:check -- expected-presentation.json
```

The checker loads the record at `LATEST_FINAL`, checks its scope and recomputes
the receipt hash. It exits 0 only for a matching active presentation, 2 for a
failed check, and 1 when the input or RPC response cannot be verified. Check
current finalized state before relying on a presentation. A saved receipt cannot
show whether the holder has withdrawn it since it was exported.

## Reproduce and inspect the evidence

The [Studio Next evidence](../deployments/presentation-studio-next.json)
records three test wallets for the issuer, holder and verifier. The issuer
creates a task in the accepted v2 registry. The holder
submits the pinned evidence and earns a credential. The verifier opens a
request and the holder presents the credential, then withdraws the
presentation. The demo checks the finalized record at each point.

```sh
npm ci
npm run presentation:live:check
```

The read-only check verifies the published demo's contract source, finalized
receipts, issued credential, and withdrawn record. It also checks the saved
active snapshot at its recorded presentation time. To reproduce the writes on
Studio Next (61997), run `npm run presentation:live:demo`. It uses disposable
wallets and simulated funds, and records submitted hashes in `artifacts/`.

```sh
python -m venv .venv-genlayer
# Activate .venv-genlayer for your shell before installing the pinned tools.
python -m pip install genlayer-test==0.29.2 genvm-linter==0.11.0
npm run genlayer:lint
npm run genlayer:test
```

The simulator runs the existing v2 registry and the new contract together on
chain ID 61997 with mocked evidence and model responses. It verifies that both
cross-contract reads use finalized state. Tests cover choosing one credential
from two, refusing unissued or unsuccessful work, matching the issuer and holder,
blocking unauthorized submission and withdrawal, cancellation and independent
verifiers, replay, and the exact expiry boundary. A test passes the resulting
contract record to the JavaScript checker, then verifies that withdrawing it
blocks the same check while preserving its original digest.

## Scope and accepted baseline

The accepted v2 Portal record `a93ea8f6…` was reviewed December 3, 2026 for 300
points. It identifies the accepted implementation with an
[immutable comparison ending at 76895b1](https://github.com/Starling-spell/orivex-app/compare/f3933943762f08943cd9de0f4b0eeec110cc9e8f...76895b1d6a936b8dfc1f4e5ce1114146922964a2).
The v2 fallback fix `7b6f4c1` was previously shipped and carries no v3 novelty
claim. Compare the submitted v3 commit with `76895b1` for the full review range.

Orivex proofs and presentations are public onchain. Selecting one proof limits
the receipt's scope. Withdrawal ends consent in this contract. The original task
credential and historical receipt remain available for audit.
