import type { Metadata } from "next";
import Link from "next/link";
import { getEnv } from "../../lib/env";
import { PhoneIcon } from "../icons";

export const metadata: Metadata = {
  title: "Privacy · Scam Second Opinion",
  description: "What happens to a message you forward: who checks it, what we keep, for how long, and how to delete it.",
};

// Every sentence on this page describes the system as built (spec §11; lib/security/redact.ts,
// lib/llm/gemini.ts store:false, lib/server/checkRecords.ts, lib/server/retention.ts, migration 0001
// share_raw_content default false). Change the code and this page together.
const UPDATED = "14 December 2026";
// The owner supplies the privacy contact (DPDP Act 2023) in PRIVACY_CONTACT; validated in lib/env.ts as one plain
// address. Unset, the page says plainly that a contact will be added before launch.

type Provider = { name: string; gets: string; why: string; note?: React.ReactNode };

const OUTSIDE: Provider[] = [
  {
    name: "Google Gemini",
    gets: "The masked text. For a screenshot, the image; for a voice note longer than 30 seconds, the recording.",
    why: "To read scam tactics such as pressure or secrecy, and to read the words in a screenshot or recording. We switch Gemini's storage off on every request.",
    note: (
      <>
        This prototype uses Gemini&apos;s free tier. Under the{" "}
        <a href="https://ai.google.dev/gemini-api/terms" rel="noopener noreferrer" target="_blank">
          Gemini API terms<span className="sr-only"> (opens in a new tab)</span>
        </a>
        , Google may use what is sent to the free tier to improve its products, so we test it only with messages we wrote
        ourselves. Real private messages would need Google&apos;s paid tier first.
      </>
    ),
  },
  {
    name: "Sarvam AI",
    gets: "Voice notes up to 30 seconds. If voice replies are on, the text of our reply.",
    why: "To turn speech into text, and to speak our answer back in your language.",
  },
  {
    name: "Google Safe Browsing",
    gets: "The links in the message, and nothing else.",
    why: "To ask whether a link is a known phishing or malware page.",
  },
  {
    name: "Domain registries (RDAP)",
    gets: "Only a website's name, such as example.in.",
    why: "To find out when the website was registered. Scam sites are often days old.",
  },
  {
    name: "The link itself",
    gets: "Our server opens the link once.",
    why: "To see where a short link really leads. The website sees a visit from our server, never from your phone.",
  },
];

export default function PrivacyPage() {
  // The same setting the retention job uses (lib/server/retention.ts), so the page cannot drift from it.
  const days = getEnv().DATA_RETENTION_DAYS;
  const contactEmail = getEnv().PRIVACY_CONTACT ?? null;
  return (
    <div className="site">
      <a className="skip" href="#content">
        Skip to the notice
      </a>
      <header className="nameplate">
        <p className="brand">Scam Second Opinion</p>
        <nav aria-label="Site">
          <Link href="/">Check a message</Link>
        </nav>
      </header>

      <main id="content">
        <section className="board framed pv-mast" aria-labelledby="pv-title">
          <span className="screw tl" aria-hidden="true" />
          <span className="screw tr" aria-hidden="true" />
          <span className="screw bl" aria-hidden="true" />
          <span className="screw br" aria-hidden="true" />
          <h1 id="pv-title" className="sign sign-md">
            What happens to your message
          </h1>
          <div className="pv-notice">
            <p>We read what you forward only to check it for scams, and we tell your family only in the way you agreed.</p>
            <p>
              We keep a masked record for {days} days, then delete it. Type <kbd>delete my data</kbd> to delete it sooner.
            </p>
            <p className="pv-prototype">
              This is a demo prototype on free AI services. Please send it only test messages, not real private ones.
            </p>
          </div>
          <nav className="pv-contents" aria-label="On this page">
            <ol>
              <li><a href="#trace">Follow one message</a></li>
              <li><a href="#family">Family alerts</a></li>
              <li><a href="#retention">How long we keep it</a></li>
              <li><a href="#rights">Your rights</a></li>
              <li><a href="#contact">Contact</a></li>
            </ol>
          </nav>
        </section>

        <div className="pv-column">
          <section id="trace" aria-labelledby="trace-heading">
            <h2 id="trace-heading" className="pv-h2">Follow one message</h2>
            <p>Say you forward us a message about a stock-tips group. This is everything that happens to it.</p>

            <ol className="pv-trace">
              <li>
                <h3>It reaches us</h3>
                <p>
                  Through WhatsApp, Telegram or this website. WhatsApp (Meta) and Telegram carry the message to us under their own
                  privacy terms. We use it for one purpose only: checking it for a scam.
                </p>
              </li>
              <li>
                <h3>We hide the secrets first</h3>
                <p>
                  Before typed text goes to any AI service, our server masks one-time passwords, card numbers, Aadhaar-like numbers,
                  PAN and bank account numbers. A screenshot or voice note can&apos;t be masked inside the file, so it is sent as it is,
                  and the words read from it are masked before anything is stored.
                </p>
              </li>
              <li>
                <h3>Our own checks run</h3>
                <p>
                  Most checks run on our server and send nothing anywhere: the rules for OTP requests, app files and UPI IDs, and our
                  copies of SEBI&apos;s register and RBI&apos;s alert list. SEBI and RBI never learn what you checked.
                </p>
              </li>
              <li>
                <h3>Outside services see only what they need</h3>
                <dl className="pv-providers">
                  {OUTSIDE.map((p) => (
                    <div key={p.name}>
                      <dt>{p.name}</dt>
                      <dd>
                        <span className="pv-gets">{p.gets}</span> {p.why}
                        {p.note ? <span className="pv-note">{p.note}</span> : null}
                      </dd>
                    </div>
                  ))}
                </dl>
              </li>
              <li>
                <h3>We answer, and keep a masked record</h3>
                <p>
                  The verdict goes back to you. We store a short record in our database (Supabase, Mumbai region): the masked text, the
                  verdict and the evidence behind it, so an answer can be checked later and repeat scams linked. We never store the
                  screenshot or the voice note.
                </p>
              </li>
              <li>
                <h3>It is deleted</h3>
                <p>
                  After {days} days the record is deleted automatically, or at once when you type <kbd>delete my data</kbd>.
                </p>
              </li>
            </ol>
          </section>

          <section id="family" aria-labelledby="family-heading">
            <h2 id="family-heading" className="pv-h2">Family alerts</h2>
            <p>
              A family member is told only after you invite them, they accept, and you choose when they hear: always, after asking
              you, or only in an emergency. We store your choice with the time you made it.
            </p>
            <p>
              An alert carries our verdict and the evidence, never your message itself, unless you switch on sharing it. If someone
              tells you to keep a secret or says you are under arrest, we tell your family even when you are unsure. That emergency
              setting is on unless you turn it off in your family settings.
            </p>
            <p>
              Phone numbers and chat addresses are stored encrypted. Your family can call you from an alert only if you chose to
              share your number.
            </p>
          </section>

          <section id="retention" aria-labelledby="retention-heading">
            <h2 id="retention-heading" className="pv-h2">How long we keep it</h2>
            <dl className="pv-providers pv-retention">
              <div>
                <dt>Check records</dt>
                <dd><span className="pv-gets">{days} days.</span> The masked text, the verdict and the evidence.</dd>
              </div>
              <div>
                <dt>The conversation&apos;s working memory</dt>
                <dd><span className="pv-gets">24 hours.</span> Your last verdict, and a question waiting for your answer.</dd>
              </div>
              <div>
                <dt>Screenshots and voice notes</dt>
                <dd><span className="pv-gets">Never stored.</span> They are read in memory and dropped.</dd>
              </div>
              <div>
                <dt>Abuse limits</dt>
                <dd><span className="pv-gets">About an hour.</span> A scrambled, keyed code of your chat ID or internet address.</dd>
              </div>
              <div>
                <dt>Server logs</dt>
                <dd><span className="pv-gets">No message text, numbers or names, ever.</span></dd>
              </div>
              <div>
                <dt>SEBI and RBI lists</dt>
                <dd><span className="pv-gets">As long as they are current.</span> They are public records, not data about you.</dd>
              </div>
            </dl>
          </section>

          <section id="rights" aria-labelledby="rights-heading">
            <h2 id="rights-heading" className="pv-h2">Your rights</h2>
            <p>Under India&apos;s Digital Personal Data Protection Act, 2023, you can withdraw consent and ask us to erase your data. In the chat, type:</p>
            <dl className="pv-commands">
              <div>
                <dt><kbd>stop alerts</kbd></dt>
                <dd>Your family stops getting alerts at once. A family member can type it too, to leave.</dd>
              </div>
              <div>
                <dt><kbd>delete my data</kbd></dt>
                <dd>Deletes your account, your check records and your family circle. We confirm only after it is done.</dd>
              </div>
            </dl>
            <p>Checks made on this website are not linked to you: there is no account, so there is nothing to delete.</p>
          </section>

          <section id="contact" aria-labelledby="contact-heading">
            <h2 id="contact-heading" className="pv-h2">Contact</h2>
            {contactEmail ? (
              <p>
                For a privacy question or complaint, write to <a href={`mailto:${contactEmail}`}>{contactEmail}</a>. If we don&apos;t
                resolve it, you can complain to the Data Protection Board of India.
              </p>
            ) : (
              <p className="pv-pending">
                A contact email for privacy questions and complaints will be added here before launch. If we don&apos;t resolve a
                complaint, you can go to the Data Protection Board of India.
              </p>
            )}
            <p className="pv-call">Lost money to a scam? Call 1930 now: it is India&apos;s national cyber-crime helpline.</p>
            <a className="call" href="tel:1930">
              <PhoneIcon size={28} />
              <span>Call 1930</span>
            </a>
          </section>
        </div>
      </main>

      <footer className="foot">
        <p>Last updated {UPDATED}. This notice describes the service as it is built today; when that changes, this page changes with it.</p>
      </footer>
    </div>
  );
}
