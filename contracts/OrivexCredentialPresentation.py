# v0.2.0
# { "Depends": "py-genlayer:1jb45aa8ynh2a9c9xn3b7qqh8sm5q93hwfp7jqmwsfhh8jpz09h6" }

from genlayer import *
from genlayer.py.public_abi import StorageType
from datetime import datetime
import hashlib
import json
import re


ZERO = "0x" + "0" * 40
MAX_WINDOW = 30 * 24 * 3600


def now() -> int:
    return int(datetime.fromisoformat(gl.message_raw["datetime"].replace("Z", "+00:00")).timestamp())


def canonical(data: dict) -> str:
    return json.dumps(data, sort_keys=True, separators=(",", ":"), ensure_ascii=True)


def digest(fields: dict) -> str:
    return hashlib.sha256(canonical(fields).encode("utf-8")).hexdigest()


def key_for(verifier: Address, request_id: str) -> str:
    if not re.fullmatch(r"[a-z0-9][a-z0-9-]{0,63}", request_id):
        raise gl.vm.UserError("OVX_PRESENTATION_INVALID_ID")
    return str(verifier).lower() + ":" + request_id


class OrivexCredentialPresentation(gl.Contract):
    registry: Address
    requests: TreeMap[str, str]

    def __init__(self, registry: str):
        address = Address(registry)
        if address == Address(ZERO):
            raise gl.vm.UserError("OVX_PRESENTATION_INVALID_REGISTRY")
        self.registry = address

    @gl.public.write
    def open_request(self, request_id: str, holder: Address, issuer: Address, expires_at: int) -> str:
        verifier = gl.message.sender_address
        key = key_for(verifier, request_id)
        if self.requests.get(key, ""):
            raise gl.vm.UserError("OVX_PRESENTATION_DUPLICATE")
        if holder == verifier or holder == issuer or holder == Address(ZERO) or issuer == Address(ZERO):
            raise gl.vm.UserError("OVX_PRESENTATION_INVALID_PARTICIPANTS")
        created_at = now()
        if type(expires_at) is not int or not created_at < expires_at <= created_at + MAX_WINDOW:
            raise gl.vm.UserError("OVX_PRESENTATION_INVALID_EXPIRY")
        self.requests[key] = canonical({
            "domain": "orivex.credential-presentation.v1",
            "chain_id": int(gl.message.chain_id),
            "contract": str(gl.message.contract_address).lower(),
            "registry": str(self.registry).lower(),
            "verifier": str(verifier).lower(),
            "holder": str(holder).lower(),
            "issuer": str(issuer).lower(),
            "request_id": request_id,
            "created_at": created_at,
            "expires_at": expires_at,
            "status": "OPEN",
        })
        return key

    @gl.public.write
    def present(self, verifier: Address, request_id: str, proof_id: u256) -> str:
        key = key_for(verifier, request_id)
        record = self._holder_record(key)
        if record["status"] != "OPEN":
            raise gl.vm.UserError("OVX_PRESENTATION_NOT_OPEN")
        presented_at = now()
        if presented_at >= record["expires_at"]:
            raise gl.vm.UserError("OVX_PRESENTATION_EXPIRED")
        if not 1 <= proof_id < 2**53:
            raise gl.vm.UserError("OVX_PRESENTATION_INVALID_PROOF")

        proof = self._finalized_credential(record, proof_id)
        record["receipt"] = {
            "proof_id": int(proof_id),
            "proof_hash": proof["proof_hash"],
            "task_id": proof["task_id"],
            "presented_at": presented_at,
        }
        committed = {name: value for name, value in record.items() if name != "status"}
        record["receipt_hash"] = digest(committed)
        record["status"] = "PRESENTED"
        self.requests[key] = canonical(record)
        return record["receipt_hash"]

    @gl.public.write
    def withdraw(self, verifier: Address, request_id: str) -> None:
        key = key_for(verifier, request_id)
        record = self._holder_record(key)
        if record["status"] != "PRESENTED":
            raise gl.vm.UserError("OVX_PRESENTATION_NOT_PRESENTED")
        record["status"] = "WITHDRAWN"
        record["withdrawn_at"] = now()
        self.requests[key] = canonical(record)

    @gl.public.write
    def cancel_request(self, request_id: str) -> None:
        key = key_for(gl.message.sender_address, request_id)
        record = self._load(key)
        if record["status"] != "OPEN":
            raise gl.vm.UserError("OVX_PRESENTATION_NOT_OPEN")
        record["status"] = "CANCELED"
        self.requests[key] = canonical(record)

    @gl.public.view
    def get_request(self, verifier: Address, request_id: str) -> str:
        raw = self.requests.get(key_for(verifier, request_id), "")
        if not raw:
            return ""
        record = json.loads(raw)
        if record["status"] in ("OPEN", "PRESENTED") and now() >= record["expires_at"]:
            record["effective_status"] = "EXPIRED"
        else:
            record["effective_status"] = record["status"]
        return canonical(record)

    @gl.public.view
    def registry_address(self) -> str:
        return str(self.registry).lower()

    def _load(self, key: str) -> dict:
        raw = self.requests.get(key, "")
        if not raw:
            raise gl.vm.UserError("OVX_PRESENTATION_UNKNOWN")
        return json.loads(raw)

    def _holder_record(self, key: str) -> dict:
        record = self._load(key)
        if gl.message.sender_address != Address(record["holder"]):
            raise gl.vm.UserError("OVX_PRESENTATION_HOLDER_REQUIRED")
        return record

    def _finalized_credential(self, request: dict, proof_id: u256) -> dict:
        reader = gl.get_contract_at(self.registry).view(state=StorageType.LATEST_FINAL)
        raw = reader.get_proof(proof_id)
        proof = json.loads(raw)
        if (proof.get("schema_version") != 3 or proof.get("domain") != "orivex.evidence-proof.v3"
                or proof.get("chain_id") != request["chain_id"]
                or str(proof.get("contract_address", "")).lower() != request["registry"]
                or proof.get("proof_id") != int(proof_id) or proof.get("status") != "SUCCESS"
                or str(proof.get("submitter", "")).lower() != request["holder"]
                # requester issued this task credential. credential_issuer, when
                # present, is the issuer used to qualify for the earlier task.
                or str(proof.get("requester", "")).lower() != request["issuer"]):
            raise gl.vm.UserError("OVX_PRESENTATION_CREDENTIAL_MISMATCH")
        committed = {name: value for name, value in proof.items() if name != "proof_hash"}
        if proof.get("proof_hash") != digest(committed):
            raise gl.vm.UserError("OVX_PRESENTATION_CREDENTIAL_DIGEST")
        if int(reader.get_credential(Address(request["holder"]), proof["task_id"])) != int(proof_id):
            raise gl.vm.UserError("OVX_PRESENTATION_NOT_ISSUED")
        return proof
