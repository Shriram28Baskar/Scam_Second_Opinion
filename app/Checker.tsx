"use client";

import { useEffect, useId, useRef, useState, type ComponentType } from "react";
import { AskIcon, ImageIcon, PhoneIcon, SirenIcon, StopIcon, TickIcon, WarnIcon, withoutLeadingEmoji } from "./icons";

type Line = { code: string; text: string; reliability: string; finding: string; source: { name: string; asOf?: string }; limitations: string[] };
type Report = {
  verdict: "SCAM" | "LIKELY_SCAM" | "CANT_VERIFY" | "NO_SIGNS_FOUND";
  language: "en" | "hi" | "ta";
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
  confirmPrompt?: { question: string; yes: string; no: string; skip: string; typeHint: string };
  readFromImageLabel: string;
  labels: { more: string; proof: string; warningSigns: string; couldntCheck: string; conflicting: string };
  paidHelp: string;
  footer: string;
};
type CheckRow = { checkId: string; status: string; required: boolean; errorCode?: string; input: { kind: string; value?: string }; source?: { name: string; freshness: string; validationPassed: boolean; failures: string[] } };
type Confirm = { token: string; values: { kind: string; value: string }[]; expiresInSeconds: number };
type ApiResponse =
  | { report: Report; checks: CheckRow[]; coverage: { complete: boolean }; ms: number; readText?: string; confirm?: Confirm; answered?: string }
  | { error: string; code?: string };

const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const IMAGE_TYPES = ["image/png", "image/jpeg", "image/webp"];

// Plain, actionable messages. Codes come from the API; nothing here is shown verbatim from a server error.
const ERRORS: Record<string, string> = {
  rate_limited: "Too many checks from this connection. Please try again in a little while.",
  payload_too_large: "That file is too big. Use a screenshot under 4 MB.",
  confirm_expired: "That question has expired. Please check the screenshot again.",
  confirm_invalid: "That answer could not be matched to your screenshot. Please check it again.",
  UNSUPPORTED_IMAGE: "Please choose a PNG, JPEG or WebP screenshot.",
  IMAGE_TYPE_MISMATCH: "This file is not the kind of image its name says. Please take a fresh screenshot.",
  NO_TEXT_FOUND: "I couldn't find any text in that image. Try a clearer screenshot, or paste the message instead.",
  MODEL_NOT_CONFIGURED: "Screenshot reading isn't set up on this server yet. Please paste the message as text.",
  network: "Couldn't reach the checker. Check your connection and try again.",
};
const errorText = (e: { error: string; code?: string }) => ERRORS[e.code ?? ""] ?? ERRORS[e.error] ?? "Something went wrong. Please try again.";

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

// The painted sign carries the verdict in words and shape; colour is the third channel, never the only one.
const VERDICT_ICON: Record<Report["verdict"], ComponentType<{ size?: number }>> = {
  SCAM: StopIcon,
  LIKELY_SCAM: WarnIcon,
  CANT_VERIFY: AskIcon,
  NO_SIGNS_FOUND: TickIcon,
};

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
  const [image, setImage] = useState<File | null>(null);
  const [imageError, setImageError] = useState("");
  const [typing, setTyping] = useState(false);
  const [correction, setCorrection] = useState("");
  const textId = useId();
  const langId = useId();
  const fileId = useId();
  const correctionId = useId();
  const fileInput = useRef<HTMLInputElement>(null);
  const questionRef = useRef<HTMLHeadingElement>(null);
  const verdictRef = useRef<HTMLHeadingElement>(null);

  const ok = result && "report" in result ? result : null;
  const r = ok?.report;
  const pendingQuestion = ok?.confirm && r?.confirmPrompt ? { ...ok.confirm, prompt: r.confirmPrompt } : null;

  // Move focus to the question so keyboard and screen-reader users land on it (§6.3a.4).
  const questionToken = pendingQuestion?.token;
  useEffect(() => {
    if (questionToken) questionRef.current?.focus();
  }, [questionToken]);

  // A new verdict: move focus to its heading so screen-reader and keyboard users land on the answer
  // (instead of a live region reading the whole card). The confirm question, when present, wins.
  const verdictKey = r && !questionToken ? `${r.verdict}:${ok?.ms}` : null;
  useEffect(() => {
    const h = verdictRef.current;
    if (!verdictKey || !h) return;
    // Focus without the browser's minimal scroll, then bring the whole painted sign into view.
    h.focus({ preventScroll: true });
    const still = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    h.closest("article")?.scrollIntoView({ block: "start", behavior: still ? "auto" : "smooth" });
  }, [verdictKey]);

  function pickImage(f: File | null | undefined) {
    setImageError("");
    if (!f) return;
    if (!IMAGE_TYPES.includes(f.type)) return setImageError(ERRORS.UNSUPPORTED_IMAGE);
    if (f.size > MAX_IMAGE_BYTES) return setImageError(ERRORS.payload_too_large);
    setImage(f);
  }

  function clearImage() {
    setImage(null);
    setImageError("");
    if (fileInput.current) fileInput.current.value = "";
  }

  async function call(url: string, init: RequestInit) {
    setLoading(true);
    try {
      const res = await fetch(url, init);
      setResult((await res.json()) as ApiResponse);
    } catch {
      setResult({ error: "network" });
    } finally {
      setLoading(false);
    }
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (loading || (!image && !text.trim())) return;
    setResult(null);
    setTyping(false);
    setCorrection("");
    if (image) {
      const form = new FormData();
      form.set("image", image);
      if (language) form.set("language", language);
      await call("/api/check", { method: "POST", body: form });
    } else {
      await call("/api/check", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(language ? { text, language } : { text }) });
    }
  }

  async function answer(kind: "yes" | "no" | "skip") {
    if (!pendingQuestion || loading) return;
    const body = kind === "no" && correction.trim() ? { token: pendingQuestion.token, answer: kind, corrections: [correction.trim()] } : { token: pendingQuestion.token, answer: kind };
    setTyping(false);
    setCorrection("");
    await call("/api/check/confirm", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  }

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
          disabled={!!image}
          required={!image}
        />
        <div
          className={`drop${image ? " has-file" : ""}`}
          onDragOver={(e) => e.preventDefault()}
          onDrop={(e) => {
            e.preventDefault();
            pickImage(e.dataTransfer.files?.[0]);
          }}
        >
          {image ? (
            <>
              <span>
                Screenshot ready: <strong>{image.name}</strong>
              </span>
              <button type="button" className="link-button" onClick={clearImage}>
                Remove screenshot
              </button>
            </>
          ) : (
            <>
              <ImageIcon size={28} className="drop-icon" />
              <label htmlFor={fileId} className="drop-label">
                Or check a screenshot
                <span className="muted small"> PNG, JPEG or WebP, up to 4 MB. Drop it here or tap to choose.</span>
              </label>
              <input id={fileId} ref={fileInput} type="file" accept={IMAGE_TYPES.join(",")} className="file" onChange={(e) => pickImage(e.target.files?.[0])} />
            </>
          )}
        </div>
        {imageError && (
          <p className="field-error" role="alert">
            {imageError}
          </p>
        )}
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
            <option value="hi" lang="hi">
              हिन्दी
            </option>
            <option value="ta" lang="ta">
              தமிழ்
            </option>
          </select>
          <button type="submit" className="primary" disabled={loading}>
            {loading ? "Checking…" : image ? "Check screenshot" : "Check it"}
          </button>
        </div>
      </form>

      <p className="sr-only" role="status">
        {loading ? "Checking…" : ""}
      </p>
      <div>
        {result && "error" in result && (
          <div className="card error" role="alert">
            {errorText(result)}
          </div>
        )}

        {pendingQuestion && (
          <section className="card confirm" aria-labelledby="confirm-q">
            <h3 id="confirm-q" ref={questionRef} tabIndex={-1}>
              {pendingQuestion.prompt.question}
            </h3>
            <ul className="confirm-values">
              {pendingQuestion.values.map((v) => (
                <li key={`${v.kind}:${v.value}`} className="mono">
                  {v.value}
                </li>
              ))}
            </ul>
            {typing ? (
              <form
                className="confirm-type"
                onSubmit={(e) => {
                  e.preventDefault();
                  void answer("no");
                }}
              >
                <label htmlFor={correctionId}>{pendingQuestion.prompt.typeHint}</label>
                <input id={correctionId} className="mono" value={correction} onChange={(e) => setCorrection(e.target.value)} maxLength={200} autoComplete="off" spellCheck={false} autoFocus />
                <div className="row">
                  <button type="submit" className="primary" disabled={loading}>
                    Check again
                  </button>
                </div>
              </form>
            ) : (
              <div className="confirm-actions">
                <button type="button" className="primary" onClick={() => void answer("yes")} disabled={loading}>
                  {pendingQuestion.prompt.yes}
                </button>
                <button type="button" className="secondary" onClick={() => setTyping(true)} disabled={loading}>
                  {pendingQuestion.prompt.no}
                </button>
                <button type="button" className="link-button" onClick={() => void answer("skip")} disabled={loading}>
                  {pendingQuestion.prompt.skip}
                </button>
              </div>
            )}
            <p className="muted small">Until you answer, I treat these values as unconfirmed, so the result below may change.</p>
          </section>
        )}

        {r && ok && (
          <article className={`card verdict ${VERDICT_CLASS[r.verdict]}`} lang={r.language}>
            <div className="verdict-sign">
              <VerdictIcon verdict={r.verdict} />
              <h3 className="verdict-title" ref={verdictRef} tabIndex={-1}>
                {withoutLeadingEmoji(r.title)}
              </h3>
            </div>
            {r.emergency && (
              <p className="emergency" role="alert">
                <SirenIcon size={26} />
                <span>{r.emergency}</span>
              </p>
            )}
            {r.reasons.length > 0 && (
              <ul className="reasons">
                {r.reasons.map((x) => (
                  <li key={x}>{x}</li>
                ))}
              </ul>
            )}
            {r.action && <p className="action">{r.action}</p>}
            <p className="body">{r.body}</p>

            {r.pendingConfirmation.length > 0 && !pendingQuestion && (
              <p className="note">I read these values from the image but couldn&apos;t confirm them with you: {r.pendingConfirmation.map((p) => p.value).join(", ")}</p>
            )}

            {ok.readText && (
              <details className="read">
                <summary>{r.readFromImageLabel}</summary>
                <blockquote className="read-text">{ok.readText}</blockquote>
              </details>
            )}

            <details className="more">
              <summary>{r.labels.more}</summary>
              {r.proof.length > 0 && <Section title={r.labels.proof} lines={r.proof} />}
              {r.warningSigns.length > 0 && <Section title={r.labels.warningSigns} lines={r.warningSigns} />}
              {r.couldntCheck.length > 0 && (
                <div className="section">
                  <h4>{r.labels.couldntCheck}</h4>
                  <ul>
                    {r.couldntCheck.map((x) => (
                      <li key={x}>{x}</li>
                    ))}
                  </ul>
                </div>
              )}
              {r.conflicting.length > 0 && (
                <div className="section">
                  <h4>{r.labels.conflicting}</h4>
                  <ul>
                    {r.conflicting.map((x) => (
                      <li key={x}>{x}</li>
                    ))}
                  </ul>
                </div>
              )}
              {/* Technical detail: English only for now, marked as such for screen readers. */}
              <div className="section" lang="en">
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
              <a href="tel:1930">
                <PhoneIcon size={22} />
                <span>{r.paidHelp}</span>
              </a>
            </p>
            <p className="muted small">{r.footer}</p>
          </article>
        )}
      </div>
    </section>
  );
}

function VerdictIcon({ verdict }: { verdict: Report["verdict"] }) {
  const I = VERDICT_ICON[verdict];
  return <I size={40} />;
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
