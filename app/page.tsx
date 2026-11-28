import Checker from "./Checker";

export default function HomePage() {
  return (
    <main className="page">
      <header className="hero">
        <p className="eyebrow">Scam Second Opinion</p>
        <h1>Not sure about a message? Get a second opinion before you pay.</h1>
        <p className="lede">
          Paste a forwarded message, link or number. We check it against real evidence: SEBI and RBI lists, the website&apos;s age, Google Safe Browsing,
          app-download tricks and known scam tactics. Then we tell you plainly what we found, and what we couldn&apos;t check.
        </p>
      </header>
      <Checker />
      <section className="how card" aria-labelledby="how-heading">
        <h2 id="how-heading">How we decide</h2>
        <ol>
          <li>
            <strong>Evidence first.</strong> “This is a scam” only when a hard, checkable fact proves it, such as an OTP request or a fake app download.
          </li>
          <li>
            <strong>AI can only raise the alarm.</strong> Our AI reads for pressure tactics, but it can never talk us down from what the evidence shows.
          </li>
          <li>
            <strong>Honest about gaps.</strong> If a check fails, we say so and never answer “no warning signs”.
          </li>
        </ol>
      </section>
    </main>
  );
}
