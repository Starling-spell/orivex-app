import hashlib
import json
import subprocess
from datetime import datetime, timezone

import pytest
from glsim.engine import SimEngine
from glsim.state import StateStore

from test_proofs import BODY, URL, mocks


ISSUER = "0x" + "11" * 20
HOLDER = "0x" + "22" * 20
VERIFIER = "0x" + "33" * 20
OTHER = "0x" + "44" * 20
NOW = int(datetime(2026, 12, 4, 12, tzinfo=timezone.utc).timestamp())
EXPIRY = NOW + 3600


class World:
    def __init__(self, engine):
        self.engine = engine
        self.vm = engine.vm
        self.final_reads = []
        self.unissued = False
        self.warp(NOW)
        self.registry, _ = engine.deploy("contracts/OrivexProofRegistry.py", sender=ISSUER)
        self.presentation, _ = engine.deploy(
            "contracts/OrivexCredentialPresentation.py", args=[self.registry], sender=VERIFIER,
        )
        upstream = self.vm._gl_call_hook

        def observe(vm, request):
            if "CallContract" in request:
                call = request["CallContract"]
                method = call["calldata"]["method"]
                self.final_reads.append((call["state"], method))
                if self.unissued and method == "get_credential":
                    from genlayer.py import calldata
                    return b"\x00" + calldata.encode(0)
            return upstream(vm, request)

        self.vm._gl_call_hook = observe

    def warp(self, ts):
        self.vm.warp(datetime.fromtimestamp(ts, timezone.utc).isoformat())

    def call(self, contract, method, args, sender):
        import genlayer.gl as gl
        gl.message_raw["datetime"] = self.vm._datetime
        return self.engine.call_method(contract, method, args, sender=sender)

    def issue(self, status="SUCCESS", issuer=ISSUER, holder=HOLDER, task="work-é-🌱"):
        self.call(self.registry, "create_task", [task, holder, "The work is complete", "All steps completed"], issuer)
        proof_id = self.call(self.registry, "submit_proof",
                             [task, "evidence-" + task, URL, hashlib.sha256(BODY).hexdigest()], holder)
        if status != "PENDING":
            mocks(self.vm, status)
            self.call(self.registry, "verify_proof", [proof_id], holder)
        return proof_id

    def open(self, request_id="work-check", issuer=ISSUER, holder=HOLDER, verifier=VERIFIER, expiry=EXPIRY):
        return self.call(self.presentation, "open_request", [request_id, holder, issuer, expiry], verifier)

    def present(self, proof_id, sender=HOLDER, verifier=VERIFIER, request_id="work-check"):
        return self.call(self.presentation, "present", [verifier, request_id, proof_id], sender)

    def get(self, verifier=VERIFIER, request_id="work-check"):
        raw = self.call(self.presentation, "get_request", [verifier, request_id], VERIFIER)
        return json.loads(raw) if raw else None


@pytest.fixture
def world():
    engine = SimEngine(StateStore(chain_id=61997, seed="orivex-credential-presentation"))
    engine.activate()
    try:
        yield World(engine)
    finally:
        engine.deactivate()


def test_holder_selects_one_finalized_credential(world):
    earlier_id = world.issue(task="older-work")
    selected_id = world.issue()
    world.open()
    receipt_hash = world.present(selected_id)
    record = world.get()
    assert selected_id != earlier_id
    assert record["effective_status"] == "PRESENTED"
    assert record["receipt"]["proof_id"] == selected_id
    assert record["receipt"]["task_id"] == "work-é-🌱"
    assert record["receipt_hash"] == receipt_hash
    assert "evidence_url" not in record["receipt"]
    assert world.final_reads == [(1, "get_proof"), (1, "get_credential")]
    with pytest.raises(Exception, match="OVX_PRESENTATION_NOT_OPEN"):
        world.present(earlier_id)
    assert world.get() == record


@pytest.mark.parametrize("status", ["PENDING", "FAILED", "INCONCLUSIVE"])
def test_unverified_work_leaves_request_open(world, status):
    proof = world.issue(status=status)
    world.open()
    with pytest.raises(Exception, match="OVX_PRESENTATION_CREDENTIAL_MISMATCH"):
        world.present(proof)
    assert world.get()["status"] == "OPEN"


@pytest.mark.parametrize("role", ["holder", "issuer"])
def test_credential_from_wrong_party_does_not_qualify(world, role):
    proof = world.issue(**{role: OTHER})
    world.open()
    with pytest.raises(Exception, match="OVX_PRESENTATION_CREDENTIAL_MISMATCH"):
        world.present(proof)
    assert world.get()["status"] == "OPEN"


def test_success_proof_without_issued_credential_cannot_be_presented(world):
    proof = world.issue()
    world.open()
    world.unissued = True
    with pytest.raises(Exception, match="OVX_PRESENTATION_NOT_ISSUED"):
        world.present(proof)
    assert world.get()["status"] == "OPEN"


def test_verifier_cannot_present_or_withdraw_on_holders_behalf(world):
    proof = world.issue()
    world.open()
    with pytest.raises(Exception, match="OVX_PRESENTATION_HOLDER_REQUIRED"):
        world.present(proof, sender=VERIFIER)
    world.present(proof)
    with pytest.raises(Exception, match="OVX_PRESENTATION_HOLDER_REQUIRED"):
        world.call(world.presentation, "withdraw", [VERIFIER, "work-check"], VERIFIER)
    assert world.get()["effective_status"] == "PRESENTED"


def test_withdrawal_keeps_receipt_but_prevents_reactivation(world):
    proof = world.issue()
    world.open()
    receipt_hash = world.present(proof)
    world.call(world.presentation, "withdraw", [VERIFIER, "work-check"], HOLDER)
    assert world.get()["effective_status"] == "WITHDRAWN"
    assert world.get()["receipt_hash"] == receipt_hash
    with pytest.raises(Exception, match="OVX_PRESENTATION_NOT_OPEN"):
        world.present(proof)


def test_expiry_is_exclusive(world):
    proof = world.issue()
    world.open()
    world.open(request_id="unanswered")
    world.warp(EXPIRY - 1)
    world.present(proof)
    world.warp(EXPIRY)
    assert world.get()["effective_status"] == "EXPIRED"
    assert world.get()["status"] == "PRESENTED"
    with pytest.raises(Exception, match="OVX_PRESENTATION_EXPIRED"):
        world.present(proof, request_id="unanswered")


def test_requests_are_namespaced_and_cancel_only_before_presentation(world):
    proof = world.issue()
    world.open()
    world.open(verifier=OTHER)
    with pytest.raises(Exception, match="OVX_PRESENTATION_DUPLICATE"):
        world.open(expiry=EXPIRY + 1)
    world.present(proof)
    assert world.get(verifier=OTHER)["status"] == "OPEN"
    world.call(world.presentation, "cancel_request", ["work-check"], OTHER)
    assert world.get(verifier=OTHER)["effective_status"] == "CANCELED"
    with pytest.raises(Exception, match="OVX_PRESENTATION_NOT_OPEN"):
        world.call(world.presentation, "cancel_request", ["work-check"], VERIFIER)


@pytest.mark.parametrize("expiry", [NOW, NOW + 30 * 86400 + 1])
def test_expiry_window_is_bounded(world, expiry):
    with pytest.raises(Exception, match="OVX_PRESENTATION_INVALID_EXPIRY"):
        world.open(expiry=expiry)


def test_consumer_checks_same_receipt_and_rejects_it_after_withdrawal(world, tmp_path):
    proof = world.issue()
    world.open()
    receipt_hash = world.present(proof)
    active = world.get()
    world.call(world.presentation, "withdraw", [VERIFIER, "work-check"], HOLDER)
    fixture = tmp_path / "presentation.json"
    fixture.write_text(json.dumps({
        "config": {
            "chainId": 61997, "contract": world.presentation.lower(), "registry": world.registry.lower(),
            "holder": HOLDER, "issuer": ISSUER, "verifier": VERIFIER, "requestId": "work-check",
        },
        "active": active, "withdrawn": world.get(), "time": NOW,
    }), encoding="utf-8")
    report = subprocess.run(["node", "--input-type=module", "-e", """
import {readFile} from 'node:fs/promises';
import {evaluatePresentation, normalizeExpected} from './scripts/check-credential-presentation.mjs';
const {config, active, withdrawn, time} = JSON.parse(await readFile(process.argv[1], 'utf8'));
const expected = normalizeExpected(config);
console.log(JSON.stringify({
  active: evaluatePresentation(expected, active, time),
  withdrawn: evaluatePresentation(expected, withdrawn, time),
}));
""", str(fixture)], check=True, capture_output=True, text=True)
    result = json.loads(report.stdout)
    assert result["active"]["verified"] is True
    assert result["active"]["receiptHash"] == receipt_hash
    assert result["withdrawn"] == {"verified": False, "reason": "CONSENT_NOT_ACTIVE"}
