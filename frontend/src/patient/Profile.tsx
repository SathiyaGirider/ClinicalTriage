import { useState, type FormEvent } from "react";
import { post, put } from "../shared/api";
import { useAuth } from "../shared/auth";
import { LANGS, useI18n } from "../shared/i18n";
import { Banner, Button, Dialog, ErrorBox, Field, Select } from "../shared/ui";

function getInitialDob(dobOrAge?: string | null): string {
  if (!dobOrAge) return "";
  if (/^\d{4}-\d{2}-\d{2}$/.test(dobOrAge)) return dobOrAge;
  return "";
}

function calculateAge(dobStr: string): number | null {
  if (!dobStr) return null;
  const birth = new Date(dobStr);
  if (isNaN(birth.getTime())) return null;
  const today = new Date();
  let age = today.getFullYear() - birth.getFullYear();
  const m = today.getMonth() - birth.getMonth();
  if (m < 0 || (m === 0 && today.getDate() < birth.getDate())) {
    age--;
  }
  return age >= 0 ? age : null;
}

export default function Profile() {
  const { me, refresh } = useAuth();
  const { t, setLang } = useI18n();

  const [f, setF] = useState({
    full_name: me?.full_name ?? "",
    dob: getInitialDob(me?.age),
    language: (me?.language ?? "en") as "en" | "ta",
    area: me?.area ?? "",
    abha_address: me?.abha_address ?? "",
  });

  const [saved, setSaved] = useState(false);
  const [err, setErr] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);

  // Scan & Share simulation states
  const [scanModalOpen, setScanModalOpen] = useState(false);
  const [authorized, setAuthorized] = useState(true);
  const [scanBusy, setScanBusy] = useState(false);
  const [scanResult, setScanResult] = useState<{
    token_label?: string;
    token_number?: number;
    action?: string;
    shared_profile?: { name: string; age: number; gender: string; abha_address: string };
  } | null>(null);
  const [scanErr, setScanErr] = useState<unknown>(null);

  // Derive age automatically from DOB in logic
  const calculatedAge = calculateAge(f.dob);
  const displayAge = calculatedAge !== null ? `${calculatedAge} years` : me?.age ? `${me.age} years` : "—";

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setSaved(false);
    setBusy(true);
    setErr(null);
    try {
      const derivedAge = calculatedAge ?? (me?.age && /^\d+$/.test(me.age) ? Number(me.age) : undefined);
      await put("/me/profile", {
        full_name: f.full_name.trim(),
        dob: f.dob || undefined,
        age: derivedAge,
        language: f.language,
        area: f.area ? f.area.trim() : undefined,
        abha_address: f.abha_address ? f.abha_address.trim() : undefined,
      });
      setLang(f.language);
      await refresh();
      setSaved(true);
    } catch (ex) {
      setErr(ex);
    } finally {
      setBusy(false);
    }
  };

  const handleSimulatedScan = async () => {
    if (!authorized) {
      setScanErr("Authorization required: Please check the box below to authorize sharing your demographic details.");
      return;
    }
    setScanBusy(true);
    setScanErr(null);
    try {
      const res = await post("/abdm/scan-and-share/patient-authorize", {
        authorized: true,
      });
      setScanResult(res);
    } catch (ex: any) {
      if (
        ex?.status === 409 ||
        (typeof ex?.message === "string" && ex.message.toLowerCase().includes("already checked in"))
      ) {
        setScanErr(
          "Already Registered: You already have an active check-in or OPD token for today. Duplicate registrations are blocked."
        );
      } else {
        setScanErr(ex);
      }
    } finally {
      setScanBusy(false);
    }
  };

  return (
    <div style={{ maxWidth: 680, margin: "0 auto", padding: "1rem 0" }}>
      <div className="card">
        <h1 style={{ marginTop: 0, marginBottom: "0.5rem" }}>{t("prof.title")}</h1>
        <p className="muted small-text" style={{ marginBottom: "1.25rem" }}>
          Update your patient registration details and simulated ABDM credentials.
        </p>

        <Banner variant="info" className="mb-2">
          <strong>ABDM Simulation:</strong> LifeLine simulates Ayushman Bharat Digital Mission (ABDM) features for local academic demonstration. Never enter real Aadhaar or government health identifiers.
        </Banner>

        <form onSubmit={submit}>
          <Field label={t("auth.full_name")} required>
            <input
              type="text"
              value={f.full_name}
              onChange={(e) => setF({ ...f, full_name: e.target.value })}
              required
              disabled={busy}
              placeholder="Your full legal name"
            />
          </Field>

          {/* Date of Birth input: age is computed dynamically from this value */}
          <Field
            label="Date of Birth (DOB)"
            hint={
              calculatedAge !== null
                ? `Current calculated age: ${calculatedAge} years old (derived automatically from your date of birth)`
                : "Select your date of birth to automatically calculate your clinical age"
            }
            required
          >
            <input
              type="date"
              value={f.dob}
              onChange={(e) => setF({ ...f, dob: e.target.value })}
              max={new Date().toISOString().split("T")[0]}
              required
              disabled={busy}
            />
          </Field>

          <Field label={t("common.language")}>
            <Select
              value={f.language}
              onChange={(e) => setF({ ...f, language: e.target.value as "en" | "ta" })}
              options={Object.entries(LANGS)
                .filter(([c]) => c === "en" || c === "ta")
                .map(([c, d]) => ({ value: c, label: d._meta.name }))}
              disabled={busy}
            />
          </Field>

          <Field label={t("auth.area")} hint="Used to display nearest hospital distances">
            <input
              type="text"
              value={f.area}
              onChange={(e) => setF({ ...f, area: e.target.value })}
              disabled={busy}
              placeholder="e.g. Adyar, Chennai"
            />
          </Field>

          <Field
            label="Synthetic ABHA Address (Simulation)"
            hint="Synthetic demo identifier (e.g. asha@abdm). Not connected to live ABDM."
          >
            <input
              type="text"
              placeholder="e.g. asha@abdm"
              value={f.abha_address}
              onChange={(e) => setF({ ...f, abha_address: e.target.value })}
              disabled={busy}
            />
          </Field>

          <ErrorBox error={err} />
          {saved && (
            <Banner variant="routine" className="mb-2">
              {t("prof.saved")}
            </Banner>
          )}

          <Button type="submit" className="block" busy={busy} style={{ marginTop: "1rem" }}>
            {t("common.save")}
          </Button>
        </form>
      </div>

      {/* LifeLine Demo Health Profile (ABDM Simulation) */}
      <div className="card" style={{ marginTop: "1.5rem" }}>
        <div className="spread" style={{ marginBottom: "0.5rem", alignItems: "center" }}>
          <h2 style={{ fontSize: "1.2rem", margin: 0 }}>LifeLine Demo Health Profile</h2>
          <span className="pill" style={{ background: "#fef3c7", color: "#92400e", fontWeight: 700, fontSize: "0.75rem", border: "1px solid #fde68a" }}>
            SIMULATION — NOT CONNECTED TO ABDM
          </span>
        </div>

        {/* Clear clinical workflow explanation */}
        <div
          style={{
            background: "var(--surface-muted)",
            border: "1px solid var(--border-subtle)",
            borderRadius: "var(--radius-md)",
            padding: "0.85rem 1rem",
            marginBottom: "1.25rem",
            fontSize: "0.88rem",
            lineHeight: 1.5,
          }}
        >
          <strong style={{ color: "var(--ink-primary)", display: "block", marginBottom: "0.25rem" }}>
            Simulated ABDM Scan &amp; Share Workflow
          </strong>
          <span className="muted">
            In the intended real-world ABDM workflow, the hospital displays its facility QR code at the registration desk.
            The patient scans the hospital's QR code using a compatible health app to initiate registration-detail sharing.
            Use the simulation button below to test this flow locally without a physical camera or live ABDM connection.
          </span>
        </div>

        {/* Digital Demo Health Profile Card */}
        <div
          style={{
            border: "1px solid var(--border-strong)",
            borderRadius: 12,
            background: "linear-gradient(135deg, #f8fafc 0%, #f1f5f9 100%)",
            padding: "1.25rem",
            boxShadow: "0 2px 6px rgba(0,0,0,0.04)",
          }}
        >
          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              borderBottom: "1px solid var(--border-subtle)",
              paddingBottom: "0.75rem",
              marginBottom: "1rem",
            }}
          >
            <div>
              <div style={{ fontSize: "0.75rem", fontWeight: 700, color: "var(--primary)", letterSpacing: "0.06em" }}>
                LIFELINE DEMO HEALTH SYSTEM
              </div>
              <div style={{ fontSize: "0.7rem", color: "var(--ink-muted)" }}>
                Simulated Patient Health Identity (Demo Only)
              </div>
            </div>
            <div style={{ fontSize: "0.75rem", fontWeight: 600, color: "#0369a1", background: "#e0f2fe", padding: "2px 8px", borderRadius: 4 }}>
              Demo Profile
            </div>
          </div>

          <div>
            <div style={{ fontSize: "1.2rem", fontWeight: 700, color: "var(--ink-primary)" }}>
              {f.full_name || me?.full_name || "Patient"}
            </div>
            <div style={{ fontSize: "0.88rem", color: "var(--ink-secondary)", marginTop: "0.35rem" }}>
              <strong>DOB:</strong> {f.dob || "Not specified"} ({displayAge})
            </div>
            <div style={{ fontSize: "0.88rem", color: "var(--ink-secondary)", marginTop: "0.2rem" }}>
              <strong>Area:</strong> {f.area || me?.area || "Chennai"}
            </div>
            <div style={{ marginTop: "0.75rem" }}>
              <div style={{ fontSize: "0.75rem", color: "var(--ink-muted)", fontWeight: 600 }}>
                Demo ABHA address (simulated):
              </div>
              <div
                style={{
                  fontFamily: "monospace",
                  fontSize: "0.95rem",
                  fontWeight: 600,
                  color: "var(--primary)",
                  marginTop: "0.25rem",
                  padding: "4px 8px",
                  background: "#ffffff",
                  border: "1px solid var(--border-subtle)",
                  borderRadius: 6,
                  display: "inline-block",
                }}
              >
                {f.abha_address || me?.abha_address || `${(me?.email || "patient").split("@")[0]}@abdm`}
              </div>
            </div>
          </div>

          <div
            style={{
              marginTop: "1rem",
              paddingTop: "0.75rem",
              borderTop: "1px dashed var(--border-subtle)",
              fontSize: "0.75rem",
              color: "var(--ink-muted)",
            }}
          >
            * Course project prototype with synthetic data. This simulated profile is NOT a verified government-issued ABHA card.
          </div>
        </div>

        {/* Scan & Share Interactive Simulation Trigger */}
        <div style={{ marginTop: "1.25rem", display: "flex", justifyContent: "flex-end" }}>
          <Button
            variant="secondary"
            onClick={() => {
              setScanResult(null);
              setScanErr(null);
              setScanModalOpen(true);
            }}
          >
            Simulate Hospital Scan &amp; Share
          </Button>
        </div>
      </div>

      {/* Simulated Hospital QR Scanner & Patient Authorization Modal */}
      <Dialog
        isOpen={scanModalOpen}
        title="Simulated ABDM Scan & Share"
        onClose={() => setScanModalOpen(false)}
        footer={
          <>
            <Button variant="ghost" onClick={() => setScanModalOpen(false)} disabled={scanBusy}>
              Close
            </Button>
            {!scanResult && (
              <Button
                variant="primary"
                onClick={handleSimulatedScan}
                disabled={scanBusy}
                loading={scanBusy}
              >
                Authorize &amp; Issue Token
              </Button>
            )}
          </>
        }
      >
        <Banner variant="info" style={{ marginBottom: "1rem" }}>
          <strong>Local Course-Project Simulation:</strong> Simulates scanning the hospital registration desk QR code at LifeLine General Hospital (OPD Desk 1). In the intended real-world workflow, the hospital displays its facility QR code and the patient scans it to initiate registration-detail sharing. This is a local simulation with synthetic data, not a real camera scan or live ABDM transaction.
        </Banner>

        <div
          style={{
            background: "var(--surface-muted)",
            border: "1px solid var(--border-subtle)",
            borderRadius: "var(--radius-md)",
            padding: "0.85rem",
            marginBottom: "1rem",
            fontSize: "0.88rem",
          }}
        >
          <div style={{ fontWeight: 600, color: "var(--ink-primary)", marginBottom: "0.25rem" }}>
            Demographic Profile to Share:
          </div>
          <div className="small-text muted">
            • <strong>Name:</strong> {f.full_name || me?.full_name || "Patient"}<br />
            • <strong>Age / DOB:</strong> {displayAge} ({f.dob || "Not specified"})<br />
            • <strong>Demo ABHA:</strong> {f.abha_address || me?.abha_address || `${(me?.email || "patient").split("@")[0]}@abdm`}
          </div>
          <div
            style={{
              marginTop: "0.6rem",
              fontSize: "0.8rem",
              color: "#0369a1",
              borderTop: "1px dashed var(--border-subtle)",
              paddingTop: "0.4rem",
            }}
          >
            <strong>Privacy Boundary:</strong> Only demographic information is shared for OPD queue registration. Medical history, past diagnoses, and prescriptions are NOT accessible via Scan &amp; Share.
          </div>
        </div>

        <label style={{ display: "flex", alignItems: "center", gap: "0.5rem", fontSize: "0.88rem", cursor: "pointer", marginBottom: "1rem" }}>
          <input
            type="checkbox"
            checked={authorized}
            onChange={(e) => setAuthorized(e.target.checked)}
            disabled={scanBusy || !!scanResult}
          />
          <span>I authorize sharing my demographic profile with the hospital registration desk to generate an OPD queue token.</span>
        </label>

        <ErrorBox error={scanErr} />

        {scanResult && (
          <Banner variant="success" style={{ marginTop: "1rem" }}>
            <strong>OPD Token Issued: {scanResult.token_label ?? `Token #${scanResult.token_number}`}</strong>
            <div className="small-text" style={{ marginTop: "0.25rem" }}>
              Action: {scanResult.action === "walk_in_registered" ? "Walk-In Token Issued" : "Arrival Confirmed"} · Patient: {scanResult.shared_profile?.name}
            </div>
          </Banner>
        )}
      </Dialog>
    </div>
  );
}
