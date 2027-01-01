// Privacy notice for the BSOD analyzer (/privacy). Keep it factual: every
// statement here must match what the service actually does (see CLAUDE.md
// "WinDBG corpus", "Stats & insights pipeline", "Crash signal" and shared/dataUseTerms.js).
import React from 'react';
import { Link } from 'react-router-dom';
import PageLayout from '../components/PageLayout';
import { DATA_USE_TERMS_VERSION } from '../shared/dataUseTerms.js';

const Privacy: React.FC = () => (
  <PageLayout
    title="Privacy & data use"
    subtitle="What happens to the crash dumps you analyze"
    description="How BSOD AI Analyzer uses crash dumps: producing your report, improving our AI, and publishing anonymous aggregate statistics."
    keywords="bsod analyzer privacy, crash dump data use, windbg analysis privacy"
    canonicalPath="/privacy"
  >
    <div className="privacy-page">
      <p className="privacy-lede">
        This notice covers the BSOD AI Analyzer at bsod.windowsforum.com and its API. It applies alongside the{' '}
        <a href="https://windowsforum.com/help/privacy-policy/" target="_blank" rel="noopener noreferrer">WindowsForum privacy policy</a>.
        {' '}Terms version {DATA_USE_TERMS_VERSION}.
      </p>

      <section>
        <h2>The short version</h2>
        <ul>
          <li>We analyze your crash dump with WinDBG and an AI model to produce your report.</li>
          <li>We keep the analysis to <strong>improve our AI</strong>, and we publish <strong>anonymous, aggregate crash statistics</strong> on the <Link to="/stats">statistics page</Link>.</li>
          <li>We send WindowsForum a short crash record (stop code, faulting driver, Windows version and the report&apos;s summary) so it can track crash trends across drivers and Windows updates. It publishes only aggregate figures.</li>
          <li>We never publish your dump, its analysis, its file name, or anything that identifies you or your PC.</li>
          <li>Using the analyzer requires agreeing to this. If you&apos;d rather not, uncheck <em>I agree to the Terms of Use and Privacy Policy</em> on the analyzer and nothing will be uploaded.</li>
        </ul>
      </section>

      <section>
        <h2>What we receive</h2>
        <ul>
          <li>The dump file you upload (or the dumps inside an archive you upload), with its file name, size and a hash of its contents.</li>
          <li>The analysis output WinDBG produces from it. Crash dumps and their analysis can contain details about your PC: Windows version and build, installed drivers and their versions, the computer&apos;s manufacturer, model and BIOS version, the processor name and other hardware details, running process names, and file paths, which may include your Windows user folder name.</li>
          <li>The report our AI writes from that analysis.</li>
          <li>Standard request data such as your IP address, used for security, rate limiting and abuse prevention.</li>
        </ul>
      </section>

      <section>
        <h2>How we use it</h2>
        <ul>
          <li><strong>To produce your report.</strong></li>
          <li><strong>To improve our AI.</strong> We keep analyses and the AI reports written from them as training and evaluation data for BSOD AI.</li>
          <li><strong>To publish anonymous statistics.</strong> The <Link to="/stats">statistics page</Link> shows only aggregate counts across many dumps, such as the most common stop codes, drivers and Windows versions.</li>
          <li>To give the AI context, prompts can include aggregate statistics from earlier analyses, such as how often a stop code is caused by a given driver. These contain no individual dump data.</li>
          <li><strong>To track crash trends.</strong> For each WinDBG analysis we send WindowsForum&apos;s crash-signal service a short record: a hash of the dump&apos;s contents, the stop code and its name, the faulting driver, the Windows version and the summary paragraph of the AI report. It does not include the dump, the WinDBG output or your IP address. WindowsForum keeps these records to track crash trends across drivers and Windows updates; it publishes only aggregate figures, never individual records.</li>
          <li><strong>To point you to related forum discussions.</strong> When a report is ready, we look up WindowsForum threads about the same crash by sending only its stop code, the stop code&apos;s name and the faulting driver&apos;s file name to WindowsForum&apos;s public search service. Nothing else from the dump or its analysis is sent, and nothing is posted to the forum unless you post it yourself.</li>
        </ul>
      </section>

      <section>
        <h2>Who processes it</h2>
        <ul>
          <li><strong>WinDBG analysis server</strong> operated by Stack Tech, which runs the debugger on your dump.</li>
          <li><strong>Google Cloud</strong> (United States) hosts the website and stores analyses and statistics (Cloud Run, BigQuery, Cloud Storage).</li>
          <li><strong>AI providers</strong> write the report: DeepSeek, Experiential Labs, OpenAI, Google (Gemini) and OpenRouter, depending on availability. Normally they receive a structured summary of the WinDBG output, not the dump file. If the WinDBG analysis is unavailable, your browser instead sends them text strings and short byte excerpts read from the dump, and that request is stored with the report. Before sending, your browser removes, from the byte excerpts as well as the text: the user folder name in Windows paths (the folder after C:\Users), the user and computer names in environment strings such as USERNAME and COMPUTERNAME, email addresses, and other whole-word occurrences of up to 128 of the names found this way (names of three or more characters, or two in scripts such as Chinese, Japanese or Korean). Names are recognized only by where they appear: a name, or part of one, that the dump shows only outside such a path, environment string or email address is not removed. A name that is also the name of a PC or hardware maker, such as Dell or NVIDIA, is removed from that path or environment string but not elsewhere, so hardware details stay readable.</li>
          <li><strong>WindowsForum&apos;s search service</strong> (mcp.windowsforum.com) receives the stop code, its name and the faulting driver&apos;s file name to find related discussions.</li>
          <li><strong>WindowsForum&apos;s crash-signal service</strong> receives and keeps the short crash record described above for each WinDBG analysis.</li>
          <li><strong>Cloudflare</strong> provides security checks (Turnstile) and delivers the site; <strong>Google AdSense</strong> shows ads on some pages and may use cookies under Google&apos;s own policies.</li>
          <li><strong>Google Analytics</strong> measures how the site is used: the pages you view, and on the analyzer when a dump is added (its dump type and size, never the file, its name or its contents), when an analysis starts and finishes (dump type and whether it succeeded), and clicks on the donation buttons. It sets its own cookies and identifiers under Google&apos;s policies. It loads on every page after your first interaction with a page, or after about a minute.</li>
        </ul>
      </section>

      <section>
        <h2>Asking BSOD AI about your crash</h2>
        <ul>
          <li>After a scan you can ask BSOD AI questions about your crash. Your question, the last few messages of the conversation and your crash report (stop code, faulting driver, summary and recommendations, plus WinDBG details such as module names and stack frames) are sent to an AI provider: Experiential Labs, or OpenAI if it is unavailable. File paths, user names in paths, IP addresses and job ids are masked first. The dump file itself is never sent.</li>
          <li>We do not store the conversation. It lives in your browser tab and is gone when you close it; our logs keep a fingerprint of each question, never its text.</li>
          <li>The chat starts with a Cloudflare Turnstile check, is limited to a few questions an hour, and only answers questions about your crash.</li>
        </ul>
      </section>

      <section>
        <h2>How long we keep it</h2>
        <ul>
          <li>The website does not store uploaded files; it passes them to the analysis server.</li>
          <li>The analysis server currently keeps uploaded dump files. It keeps its own full copy of the analysis output for about 30 days after that analysis is stored in our private dataset, then keeps only a short summary.</li>
          <li>The stored analysis and AI report, including the request sent to the AI provider, are kept in our private dataset to improve the AI. They are not public.</li>
          <li>Server logs are kept for up to 30 days.</li>
        </ul>
      </section>

      <section>
        <h2>Your choices</h2>
        <ul>
          <li>You can decline by unchecking the box on the <Link to="/analyzer">analyzer</Link>. The analyzer can&apos;t be used while it&apos;s unchecked, and nothing is uploaded.</li>
          <li>To ask us to delete an analysis you submitted, <a href="https://windowsforum.com/misc/contact" target="_blank" rel="noopener noreferrer">contact us</a> with the dump&apos;s file name and the date you analyzed it.</li>
        </ul>
      </section>

      <section>
        <h2>API users</h2>
        <p>Dumps submitted through the BSOD Analyzer API are handled the same way, including the related forum thread lookup. Using an API key means you accept this notice on behalf of the dumps you submit.</p>
      </section>

      <section>
        <h2>Changes</h2>
        <p>If we change how crash data is used, we&apos;ll update this page and its terms version, and the analyzer will ask you to agree again.</p>
      </section>
    </div>
  </PageLayout>
);

export default Privacy;
