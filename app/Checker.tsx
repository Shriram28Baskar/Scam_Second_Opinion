"use client";

import { useId, useState } from "react";

type Line = { code: string; text: string; reliability: string; finding: string; source: { name: string; asOf?: string }; limitations: string[] };
type Report = {
  verdict: "SCAM" | "LIKELY_SCAM" | "CANT_VERIFY" | "NO_SIGNS_FOUND";
  title: string;
  body: string;
  reasons: string[];
  action: string;
  emergency?: string;
  proof: Line[];
  warningSigns: Line[];
  couldntCheck: string[];
  conflicting: string[];
  pendingConfirmation: { kind: string; value: string }[];
  paidHelp: string;
  footer: string;
};
type CheckRow = { checkId: string; status: string; required: boolean; errorCode?: string; input: { kind: string; value?: string }; source?: { name: string; freshness: string; validationPassed: boolean; failures: string[] } };
type ApiResponse = { report: Report; checks: CheckRow[]; coverage: { complete: boolean }; ms: number } | { error: string };

const SAMPLES: { label: string; text: string }[] = [
  {
    label: "Fake stock-tip group",
    text: "Welcome to VIP Profit Club 🚀 We are SEBI registered (INH000012345). Guaranteed 30% monthly returns. Download our trading app https://vip-profit-club.example/app/VIPTrade.apk and pay the joining fee to vipprofit@ybl today only!",
  },
  {
    label: "Digital arrest",
    text: "This is CBI officer Rajesh. A parcel with drugs was found in your name. You are under digital arrest. Stay on video call and do not tell anyone in your family. Install AnyDesk for verification.",
  },
  {
    label: "KYC block (Hindi)",
    text: "प्रिय ग्राहक, आपका SBI खाता आज बंद हो जाएगा। KYC अपडेट करने के लिए तुरंत अपना ओटीपी बताइए।",
  },
  {
    label: "Real bank OTP SMS",
    text: "482913 is your OTP for a transaction of Rs 1,250 at Amazon. Do not share it with anyone. - SBI",
  },
];

const VERDICT_CLASS: Record<Report["verdict"], string> = {
  SCAM: "v-scam",
  LIKELY_SCAM: "v-likely",
  CANT_VERIFY: "v-unsure",
  NO_SIGNS_FOUND: "v-clear",
};

// Untrusted-source failures (§6.3a.3) as opposed to "the check could not run".
const UNVERIFIED = new Set(["SOURCE_UNVERIFIED", "ROW_UNSOURCED", "RULE_BASIS_UNVERIFIED", "EXTRACTOR_VERSION_MISMATCH"]);

const STATUS_LABEL: Record<string, string> = {
  MATCH: "found something",
  NO_MATCH: "nothing found",
  NO_DATA: "no data",
  ERROR: "couldn't run",
  SKIPPED: "skipped",
  NOT_APPLICABLE: "not applicable",
};

export default function Checker() {
  const [text, setText] = useState("");
  const [language, setLanguage] = useState<"" | "en" | "hi" | "ta">("");
  const [loading, setLoading] = useState(false);
  const [result, setResult] = useState<ApiResponse | null>(null);
  const textId = useId();
  const langId = useId();

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!text.trim() || loading) return;
    setLoading(true);
    setResult(null);
    try {
      const res = await fetch("/api/check", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(language ? { text, language } : { text }),
      });
      setResult((await res.json()) as ApiResponse);
    } catch {
      setResult({ error: "network" });
    } finally {
      setLoading(false);
    }
  }

  const ok = result && "report" in result ? result : null;
  const r = ok?.report;

  return (
    <section className="checker" aria-labelledby="check-heading">
      <h2 id="check-heading" className="sr-only">
        Check a message
      </h2>
      <form onSubmit={submit} className="card form">
        <label htmlFor={textId} className="label">
          Paste the suspicious message, link or number
        </label>
        <textarea
          id={textId}
          value={text}
          onChange={(e) => setText(e.target.value)}
          rows={6}
          maxLength={8000}
          placeholder="e.g. “Your account will be blocked today. Share the OTP to keep it active.”"
          required
        />
        <div className="samples" role="group" aria-label="Try an example">
          <span className="muted">Try an example:</span>
          {SAMPLES.map((s) => (
            <button type="button" key={s.label} className="chip" onClick={() => setText(s.text)}>
              {s.label}
            </button>
          ))}
        </div>
        <div className="row">
          <label htmlFor={langId} className="muted">
            Reply in
          </label>
          <select id={langId} value={language} onChange={(e) => setLanguage(e.target.value as typeof language)}>
            <option value="">Same as the message</option>
            <option value="en">English</option>
            <option value="hi">हिन्दी</option>
            <option value="ta">தமிழ்</option>
          </select>
          <button type="submit" className="primary" disabled={loading || !text.trim()}>
            {loading ? "Checking… 🔍" : "Check it"}
          </button>
        </div>
      </form>

      <div aria-live="polite">
        {result && "error" in result && (
          <div className="card error" role="alert">
            {result.error === "rate_limited" ? "Too many checks from this connection. Please try again later." : "Something went wrong. Please try again."}
          </div>
        )}

        {r && ok && (
          <article className={`card verdict ${VERDICT_CLASS[r.verdict]}`}>
            {r.emergency && (
              <p className="emergency" role="alert">
                🚨 {r.emergency}
              </p>
            )}
            <h3 className="verdict-title">{r.title}</h3>
            {r.reasons.length > 0 && (
              <ul className="reasons">
                {r.reasons.map((x) => (
                  <li key={x}>{x}</li>
                ))}
              </ul>
            )}
            {r.action && <p className="action">{r.action}</p>}
            <p className="body">{r.body}</p>

            {r.pendingConfirmation.length > 0 && (
              <p className="note">Please confirm: {r.pendingConfirmation.map((p) => p.value).join(", ")}</p>
            )}

            <details className="more">
              <summary>Tell me more</summary>
              {r.proof.length > 0 && <Section title="Proof" lines={r.proof} />}
              {r.warningSigns.length > 0 && <Section title="Warning signs" lines={r.warningSigns} />}
              {r.couldntCheck.length > 0 && (
                <div className="section">
                  <h4>Couldn&apos;t check</h4>
                  <ul>
                    {r.couldntCheck.map((x) => (
                      <li key={x}>{x}</li>
                    ))}
                  </ul>
                </div>
              )}
              {r.conflicting.length > 0 && (
                <div className="section">
                  <h4>Conflicting signals</h4>
                  <ul>
                    {r.conflicting.map((x) => (
                      <li key={x}>{x}</li>
                    ))}
                  </ul>
                </div>
              )}
              <div className="section">
                <h4>Every check we ran</h4>
                <div className="table-wrap">
                  <table>
                    <thead>
                      <tr>
                        <th scope="col">Check</th>
                        <th scope="col">On</th>
                        <th scope="col">Result</th>
                        <th scope="col">Source</th>
                      </tr>
                    </thead>
                    <tbody>
                      {ok.checks.map((c, i) => (
                        <tr key={`${c.checkId}-${i}`}>
                          <td>
                            {c.checkId.replace(/_/g, " ")}
                            {c.required && <span className="req" title="Required for a 'no warning signs' answer"> *</span>}
                          </td>
                          <td className="mono">{c.input.value ?? "message"}</td>
                          <td>
                            {STATUS_LABEL[c.status] ?? c.status}
                            {c.errorCode ? <span className="muted"> ({c.errorCode})</span> : null}
                          </td>
                          <td>
                            {c.source ? (
                              <>
                                {c.source.name}
                                {c.source.failures.some((f) => UNVERIFIED.has(f)) && <span className="muted"> · source not yet verified</span>}
                              </>
                            ) : (
                              "—"
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                <p className="muted small">* required before we can say “no warning signs”. Checked in {ok.ms} ms.</p>
              </div>
            </details>

            <p className="paid">
              <a href="tel:1930">📞 {r.paidHelp}</a>
            </p>
            <p className="muted small">{r.footer}</p>
          </article>
        )}
      </div>
    </section>
  );
}

function Section({ title, lines }: { title: string; lines: Line[] }) {
  return (
    <div className="section">
      <h4>{title}</h4>
      <ul>
        {lines.map((l, i) => (
          <li key={`${l.code}-${i}`}>
            <span>{l.text}</span>
            <span className="meta">
              {l.source.name}
              {l.source.asOf ? ` · as of ${l.source.asOf.slice(0, 10)}` : ""} · {l.reliability.toLowerCase()}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}
