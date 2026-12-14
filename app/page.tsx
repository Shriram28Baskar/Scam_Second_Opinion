import Link from "next/link";
import { t } from "../lib/i18n";
import Checker from "./Checker";
import { MarkIcon, PhoneIcon, StopIcon, withoutLeadingEmoji } from "./icons";

// What the checker really runs (lib/pipeline/checks). Source names match data/registries/sources.json.
const CHECKS: { name: string; asks: string; source: string }[] = [
  { name: "SEBI register", asks: "Is that “SEBI-registered” number really on SEBI's list?", source: "Our copy of SEBI's recognised intermediaries (still being verified)" },
  { name: "RBI alert list", asks: "Is the trading platform on RBI's warning list?", source: "RBI Alert List of unauthorised forex platforms" },
  { name: "Website age", asks: "Was the website registered only days ago?", source: "RDAP, the domain registries' own records" },
  { name: "Known bad links", asks: "Is the link a known phishing or malware page?", source: "Google Safe Browsing" },
  { name: "Short links", asks: "Where does the short link really lead?", source: "Our own redirect checker" },
  { name: "Look-alike sites", asks: "A bank's name on the wrong domain, or “government” off .gov.in?", source: "Curated official brand domains" },
  { name: "App files", asks: "Does it install an app file from outside the Play Store?", source: "Our rule on .apk links and files" },
  { name: "OTP and screen sharing", asks: "Does it ask for an OTP, or to install AnyDesk?", source: "Our rules on the message text" },
  { name: "UPI ID", asks: "Is investment money going to a personal UPI ID?", source: "Our rule on UPI handles" },
  { name: "Phone number", asks: "Does a number claiming to be Indian come from abroad?", source: "The number's country code" },
  { name: "Scam tactics", asks: "Pressure, secrecy, guaranteed returns?", source: "AI reading, which can raise the alarm but never lower it" },
];

export default function HomePage() {
  // The example conversation reuses the bot's own sentences (lib/i18n), so it shows what the product says.
  const amma = "Amma";
  const priya = "Priya";
  return (
    <div className="site">
      <a className="skip" href="#check">
        Skip to the checker
      </a>
      <header className="nameplate">
        <p className="brand">
          <MarkIcon size={30} />
          <span>Scam Second Opinion</span>
        </p>
        <nav aria-label="On this page">
          <a href="#checks">What we check</a>
          <a href="#decide">How we decide</a>
          <a href="#family">Family</a>
          <a href="#paid" className="nav-paid">
            Already paid?
          </a>
        </nav>
      </header>

      <main>
        <section className="board hero" aria-labelledby="hero-heading">
          <span className="screw tl" aria-hidden="true" />
          <span className="screw tr" aria-hidden="true" />
          <span className="screw bl" aria-hidden="true" />
          <span className="screw br" aria-hidden="true" />
          <div className="hero-copy">
            <h1 id="hero-heading" className="sign">
              <span className="sign-en">Check it before you pay.</span>
              <span className="sign-hi" lang="hi">
                पैसे देने से पहले जाँच लें।
              </span>
              <span className="sign-ta" lang="ta">
                பணம் கொடுக்கும் முன் சரிபாருங்கள்.
              </span>
            </h1>
            <hr className="paint-rule" />
            <p className="lede">
              Paste the forwarded message, link or number, or drop a screenshot. We check it against real evidence and answer in English, Hindi or Tamil: what we
              found, where it came from, and what we couldn&apos;t check.
            </p>
          </div>
          <div id="check" className="hero-checker">
            <Checker />
          </div>
        </section>

        <section id="checks" className="board rate" aria-labelledby="checks-heading">
          <div className="rate-head">
            <h2 id="checks-heading" className="sign sign-md">
              What we check
            </h2>
            <p>Every answer lists which of these ran, what each found, and its source. When one can&apos;t run, the answer says so.</p>
          </div>
          <ul className="rate-list">
            {CHECKS.map((c) => (
              <li key={c.name}>
                <span className="rate-name">{c.name}</span>
                <span className="rate-leader" aria-hidden="true" />
                <span className="rate-asks">{c.asks}</span>
                <span className="rate-source">{c.source}</span>
              </li>
            ))}
          </ul>
        </section>

        <section id="decide" className="board night framed" aria-labelledby="decide-heading">
          <span className="screw tl" aria-hidden="true" />
          <span className="screw tr" aria-hidden="true" />
          <span className="screw bl" aria-hidden="true" />
          <span className="screw br" aria-hidden="true" />
          <h2 id="decide-heading" className="sign sign-md">
            How we decide
          </h2>
          <ul className="rules">
            <li>
              <strong>Evidence first.</strong> We say “this is a scam” only when a hard, checkable fact proves it, such as an OTP request or an app file from outside
              the Play Store.
            </li>
            <li>
              <strong>AI can only raise the alarm.</strong> Our AI reads for pressure tactics, but it can never talk us down from what the evidence shows.
            </li>
            <li>
              <strong>Honest about gaps.</strong> If a check fails, we say so, and we never answer “no warning signs”.
            </li>
          </ul>
        </section>

        <section id="family" className="board family" aria-labelledby="family-heading">
          <div className="family-copy">
            <h2 id="family-heading" className="sign sign-md">
              The family hears about it
            </h2>
            <p>
              On WhatsApp and Telegram, a parent forwards anything that worries them, even a voice note. When it looks dangerous, the bot tells the family member
              they chose, in the way they chose: always, after asking, or only in an emergency.
            </p>
            <p>The family member gets the verdict and the proof, not the parent&apos;s private messages.</p>
            <p className="aside">The chat bots are built and in testing. There is no public number to message yet.</p>
          </div>
          <figure className="chat" aria-labelledby="chat-caption">
            <figcaption id="chat-caption">An example conversation (made up)</figcaption>
            <ol className="chat-thread">
              <li className="bubble from-elder">
                <span className="who">{amma} forwards</span>
                <span lang="ta">லாபம் உறுதி! VIP பங்கு குழு. எங்கள் செயலி: vip-profit-club.example/app/VIPTrade.apk</span>
              </li>
              <li className="bubble from-bot" lang="ta">
                <span className="who" lang="en">
                  The bot replies, in Tamil
                </span>
                <strong className="bubble-title">
                  <StopIcon size={20} /> {withoutLeadingEmoji(t("ta", "verdict.SCAM.title"))}
                </strong>
                <span>{t("ta", "evidence.SIDELOAD_APP")}</span>
                <span>{t("ta", "guardian.telling", { guardian: priya })}</span>
              </li>
              <li className="bubble to-guardian">
                <span className="who">{priya} gets an alert</span>
                <strong className="bubble-title">{withoutLeadingEmoji(t("en", "guardian.header.high", { elder: amma, language: "Tamil" }))}</strong>
                <span>Proof: {t("en", "evidence.SIDELOAD_APP")}</span>
              </li>
            </ol>
          </figure>
        </section>

        <section id="paid" className="board danger framed" aria-labelledby="paid-heading">
          <span className="screw tl" aria-hidden="true" />
          <span className="screw tr" aria-hidden="true" />
          <span className="screw bl" aria-hidden="true" />
          <span className="screw br" aria-hidden="true" />
          <h2 id="paid-heading" className="sign sign-md">
            Already paid? Call 1930 right now.
          </h2>
          <p>1930 is India&apos;s national cybercrime helpline. Call it first, then report the fraud online. On WhatsApp, the bot helps write the complaint and tells the family straight away.</p>
          <div className="paid-actions">
            <a className="call" href="tel:1930">
              <PhoneIcon size={28} />
              <span>Call 1930</span>
            </a>
            <a className="report" href="https://cybercrime.gov.in" rel="noopener noreferrer" target="_blank">
              Report at cybercrime.gov.in
              <span className="sr-only"> (opens in a new tab)</span>
            </a>
          </div>
        </section>
      </main>

      <footer className="foot">
        <p>{t("en", "ui.footer")}</p>
        <p>The example messages and the conversation on this page are made up for demonstration.</p>
        <p>
          <Link href="/privacy">Privacy: what happens to your message</Link>
        </p>
      </footer>
    </div>
  );
}
