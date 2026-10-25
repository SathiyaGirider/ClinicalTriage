"""
Tests for ABDM Mock Gateway, Consent Lifecycle, Read Enforcement,
Crypto Transfer, and Scan & Share (Simulation).
"""

from datetime import date, datetime, timedelta, timezone
import json
import pytest
from sqlmodel import Session, select

from app.abdm_mock import crypto
from app.abdm_mock.gateway import MockGateway, get_gateway
from app.abdm_mock.router import SYNTHETIC_ABHA_REGEX
from app.ehr import fhir_mapper
from app.ehr.adapter import EncounterRecord, PrescriptionItem
from app.models import (
    Appointment,
    AuditLog,
    ConsentRequest,
    Doctor,
    Hospital,
    NurseAssignment,
    Patient,
    User,
)


def test_synthetic_abha_regex():
    assert bool(__import__("re").match(SYNTHETIC_ABHA_REGEX, "anitha.kumar@abdm"))
    assert bool(__import__("re").match(SYNTHETIC_ABHA_REGEX, "patient1@demo"))
    assert bool(__import__("re").match(SYNTHETIC_ABHA_REGEX, "john_doe@sbx"))
    # Rejects real or non-simulation ABHA addresses
    assert not bool(__import__("re").match(SYNTHETIC_ABHA_REGEX, "14-digit-abha-number"))
    assert not bool(__import__("re").match(SYNTHETIC_ABHA_REGEX, "user@gmail.com"))
    assert not bool(__import__("re").match(SYNTHETIC_ABHA_REGEX, "user@realabha"))


def test_crypto_bundle_transfer_roundtrip():
    """
    Simulated ECDH key agreement + AES-256-GCM + ECDSA signature roundtrip.
    """
    bundle = {
        "resourceType": "Bundle",
        "type": "document",
        "id": "bundle-demo-1",
        "entry": [{"resource": {"resourceType": "Composition", "title": "OP Consult Note"}}],
    }
    sender_doc_id = 101
    recipient_doc_id = 202

    envelope = crypto.encrypt_and_sign_bundle(
        bundle_dict=bundle,
        sender_doctor_id=sender_doc_id,
        recipient_doctor_id=recipient_doc_id,
    )
    assert envelope["protocol"] == "ABDM-Simulated-ECDH-AES-GCM-v1"
    assert envelope["sender_doctor_id"] == sender_doc_id
    assert envelope["recipient_doctor_id"] == recipient_doc_id
    assert "ciphertext_b64" in envelope
    assert "signature_b64" in envelope

    # Decrypt and verify with recipient
    decrypted = crypto.decrypt_and_verify_bundle(envelope, recipient_doctor_id=recipient_doc_id)
    assert decrypted["resourceType"] == "Bundle"
    assert decrypted["id"] == "bundle-demo-1"


def test_crypto_signature_tamper_fails():
    """Tampering with the ciphertext or signature must fail verification."""
    bundle = {"resourceType": "Bundle", "id": "test"}
    envelope = crypto.encrypt_and_sign_bundle(bundle, 1, 2)
    # Corrupt signature
    envelope["signature_b64"] = "AAAA" + envelope["signature_b64"][4:]
    with pytest.raises(ValueError, match="failed"):
        crypto.decrypt_and_verify_bundle(envelope, recipient_doctor_id=2)


def test_consent_lifecycle_and_expiry_enforcement(db: Session):
    """
    Test request -> grant -> check -> revoke -> expire.
    """
    gateway = MockGateway()

    # Create test entities
    h = Hospital(name="ABDM Test Hospital", address="Addr", area="Area", lat=13.0, lon=80.0, opd_hours="9-5", walk_in_window_text="9-11", er_phone="108")
    db.add(h)
    db.flush()

    u_pat = User(email="pat_abdm@demo.test", password_hash="x", role="patient", full_name="Pat ABDM")
    u_doc = User(email="doc_abdm@demo.test", password_hash="x", role="doctor", full_name="Dr ABDM")
    db.add(u_pat)
    db.add(u_doc)
    db.flush()

    pat = Patient(user_id=u_pat.id, abha_address="pat.abdm@abdm", language="en")
    doc = Doctor(user_id=u_doc.id, hospital_id=h.id, name="Dr ABDM", specialty="General", area="Area", lat=13.0, lon=80.0)
    db.add(pat)
    db.add(doc)
    db.commit()

    # 1. Doctor requests consent
    req = gateway.create_consent_request(
        db=db,
        doctor_id=doc.id,
        hospital_id=h.id,
        patient_id=u_pat.id,
        purpose="Care and treatment",
        hi_types=["OPConsultNote", "Prescription"],
        date_from=date(2026, 1, 1),
        date_to=date(2026, 12, 31),
    )
    assert req.status == "REQUESTED"
    assert req.patient_id == u_pat.id
    assert req.doctor_id == doc.id

    # Check validity while pending -> False
    valid, reason, _ = gateway.check_consent_validity(db, req.id, doc.id, u_pat.id)
    assert not valid
    assert "REQUESTED" in reason

    # 2. Patient denies consent
    req_denied = gateway.create_consent_request(
        db=db,
        doctor_id=doc.id,
        hospital_id=h.id,
        patient_id=u_pat.id,
        purpose="Second opinion",
        hi_types=["OPConsultNote"],
        date_from=date(2026, 1, 1),
        date_to=date(2026, 12, 31),
    )
    req_denied = gateway.deny_consent_request(db, req_denied.id, u_pat.id)
    assert req_denied.status == "DENIED"
    valid, reason, _ = gateway.check_consent_validity(db, req_denied.id, doc.id, u_pat.id)
    assert not valid
    assert "DENIED" in reason

    # 3. Patient grants consent on first request for 24h
    granted = gateway.grant_consent_request(
        db=db,
        consent_id=req.id,
        patient_id=u_pat.id,
        duration_hours=24,
        approved_hi_types=["OPConsultNote"],  # excluded prescription
    )
    assert granted.status == "GRANTED"
    assert granted.expires_at is not None
    assert json.loads(granted.hi_types_json) == ["OPConsultNote"]

    # Now valid for requesting doctor
    valid, reason, _ = gateway.check_consent_validity(db, granted.id, doc.id, u_pat.id)
    assert valid

    # Refused for wrong doctor
    valid_wrong, reason_wrong, _ = gateway.check_consent_validity(db, granted.id, 9999, u_pat.id)
    assert not valid_wrong
    assert "Requester doctor does not match" in reason_wrong

    # 4. Patient revokes consent
    revoked = gateway.revoke_consent_request(db, granted.id, u_pat.id)
    assert revoked.status == "REVOKED"
    valid_rev, reason_rev, _ = gateway.check_consent_validity(db, granted.id, doc.id, u_pat.id)
    assert not valid_rev
    assert "REVOKED" in reason_rev

    # 5. Dynamic expiry on read
    req_expired = gateway.create_consent_request(
        db=db,
        doctor_id=doc.id,
        hospital_id=h.id,
        patient_id=u_pat.id,
        purpose="Followup",
        hi_types=["OPConsultNote"],
        date_from=date(2026, 1, 1),
        date_to=date(2026, 12, 31),
    )
    # Grant with expiry in the past
    from app.common import timeutil
    req_expired.status = "GRANTED"
    req_expired.expires_at = timeutil.now() - timedelta(hours=2)
    db.add(req_expired)
    db.commit()

    valid_exp, reason_exp, updated = gateway.check_consent_validity(db, req_expired.id, doc.id, u_pat.id)
    assert not valid_exp
    assert "expired" in reason_exp
    assert updated.status == "EXPIRED"


def test_fhir_mapper_document_bundles():
    """Verify ehr/fhir_mapper generates valid R4 Document Bundle with Composition."""
    enc = EncounterRecord(
        id=42,
        patient_id=1,
        doctor_id=10,
        date=date(2026, 2, 1),
        diagnosis_text="Type 2 Diabetes Mellitus",
        diagnosis_code="E11.9",
        clinical_notes="Diet modification advised.",
        doctor_name="Dr. Rao",
        specialty="Endocrinology",
        hospital_name="Apex Care",
        prescriptions=[
            PrescriptionItem(drug="Metformin", dose="500 mg", frequency="BD", duration="30 days", instructions="After meals")
        ],
    )

    # Document bundle with prescriptions
    bundle = fhir_mapper.op_consult_note_document_bundle(enc, diagnoses_only=False)
    assert bundle["resourceType"] == "Bundle"
    assert bundle["type"] == "document"
    assert len(bundle["entry"]) >= 2
    comp = bundle["entry"][0]["resource"]
    assert comp["resourceType"] == "Composition"
    assert comp["status"] == "final"
    assert "OPConsultNote" in str(comp["type"])

    # Document bundle diagnoses only (prescription minimisation)
    bundle_min = fhir_mapper.op_consult_note_document_bundle(enc, diagnoses_only=True)
    assert bundle_min["resourceType"] == "Bundle"
    entries = [e["resource"]["resourceType"] for e in bundle_min["entry"]]
    assert "MedicationRequest" not in entries


# -----------------------------------------------------------------------------
# ABDM Scan & Share Verification Tests
# -----------------------------------------------------------------------------

def test_hospital_source_of_facility_qr(client, H):
    """
    1. The hospital/nurse desk is the source of the facility QR code,
       not the patient profile. The QR payload contains only facility/counter routing,
       with zero patient demographic or health data.
    """
    r = client.get("/abdm/facility-qr", headers=H("nurse.adyar"))
    assert r.status_code == 200, r.text
    data = r.json()
    assert data["is_facility_qr"] is True
    assert "LifeLine" in data["hospital_name"]
    assert "IN-HOSP-" in data["facility_id"]
    assert "FAC-LL-" in data["facility_code"]
    assert "abdm-sim://facility/" in data["qr_payload"]
    # Verify no patient details exist in the facility QR code
    assert "patient" not in data["qr_payload"].lower()
    assert "patient_id" not in data
    assert "name" not in data or data.get("name") is None


def test_patient_explicit_authorization_required(client, H):
    """
    2. Patient must explicitly authorize simulated registration sharing.
       Unauthorized or unconfirmed requests are rejected by the server.
    """
    # Attempt nurse-side Scan & Share without patient authorization
    r = client.post(
        "/abdm/scan-and-share",
        json={
            "full_name": "Test Patient",
            "age": 28,
            "gender": "female",
            "abha_address": "test.patient@abdm",
            "patient_authorized": False,
        },
        headers=H("nurse.adyar"),
    )
    assert r.status_code == 400
    assert "explicitly authorize" in r.json()["detail"]

    # Attempt patient-side Scan & Share without authorization
    r_pat = client.post(
        "/abdm/scan-and-share/patient-authorize",
        json={"authorized": False},
        headers=H("asha"),
    )
    assert r_pat.status_code == 400
    assert "authorization is required" in r_pat.json()["detail"]


def test_unauthorized_requests_rejected(client, H):
    """
    3. Unauthorized requests cannot retrieve patient details or trigger registration.
    """
    # Unauthenticated request to scan and share
    r = client.post(
        "/abdm/scan-and-share",
        json={
            "full_name": "Unauth Test",
            "age": 25,
            "gender": "male",
            "abha_address": "unauth@abdm",
            "patient_authorized": True,
        },
    )
    assert r.status_code == 401

    # Wrong role (patient attempting nurse endpoint)
    r_wrong_role = client.post(
        "/abdm/scan-and-share",
        json={
            "full_name": "Unauth Test",
            "age": 25,
            "gender": "male",
            "abha_address": "unauth@abdm",
            "patient_authorized": True,
        },
        headers=H("asha"),
    )
    assert r_wrong_role.status_code == 403

    # Unauthenticated facility QR fetch
    r_qr_unauth = client.get("/abdm/facility-qr")
    assert r_qr_unauth.status_code == 401


def test_registration_does_not_grant_medical_records(client, H, db):
    """
    4. Successful Scan & Share registration strictly does NOT grant access
       to historical medical records, past diagnoses, or prescriptions.
    """
    # Register walk-in via Scan & Share with explicit authorization
    r = client.post(
        "/abdm/scan-and-share",
        json={
            "full_name": "Kavitha Raman",
            "age": 42,
            "gender": "female",
            "abha_address": "kavitha.raman@abdm",
            "patient_authorized": True,
        },
        headers=H("nurse.adyar"),
    )
    assert r.status_code == 200, r.text
    res = r.json()
    assert res["action"] == "walk_in_registered"
    assert res["token_label"].startswith("W-")

    # Find the newly created patient
    pat_user = db.exec(select(User).where(User.full_name == "Kavitha Raman")).first()
    assert pat_user is not None

    # Verify no ConsentRequest was created
    consents = db.exec(select(ConsentRequest).where(ConsentRequest.patient_id == pat_user.id)).all()
    assert len(consents) == 0

    # Doctor attempts to fetch records without granted consent -> must be refused 403
    r_records = client.get(
        f"/abdm/records/patient/{pat_user.id}?consent_request_id=9999",
        headers=H("dr.gm.adyar"),
    )
    assert r_records.status_code == 403


def test_tokens_not_duplicated_or_reused(client, H):
    """
    5. Tokens are not duplicated or reused. Attempting to check-in or register
       again on the same day raises an error preventing duplicate tokens.
    """
    # First Scan & Share check-in for Asha
    r1 = client.post(
        "/abdm/scan-and-share/patient-authorize",
        json={"authorized": True},
        headers=H("asha"),
    )
    assert r1.status_code == 200, r1.text
    token1 = r1.json().get("token_label")
    assert token1 is not None

    # Second Scan & Share check-in attempt for Asha on the same day -> must be rejected 409
    r2 = client.post(
        "/abdm/scan-and-share/patient-authorize",
        json={"authorized": True},
        headers=H("asha"),
    )
    assert r2.status_code == 409
    assert "already checked in" in r2.json()["detail"].lower()

