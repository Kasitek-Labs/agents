import {
  ArrowRight,
  ArrowUpRight,
  BookOpen,
  MessageSquare,
  SlidersHorizontal,
} from "lucide-react";

const GITHUB_URL = "https://github.com/Kasitek-Labs/agents";
const DOCS_URL = "https://github.com/Kasitek-Labs/agents/tree/main/docs";

export function App() {
  return (
    <div className="marketing">
      <nav className="marketing-nav" aria-label="Public navigation">
        <a href="/" className="marketing-brand">
          kasitek<span>/ agents</span>
        </a>
        <div>
          <a href={DOCS_URL} target="_blank" rel="noreferrer">
            Docs
          </a>
          <a href="/ui/">
            Open console
            <ArrowUpRight size={14} aria-hidden="true" />
          </a>
        </div>
      </nav>

      <main>
        <section className="marketing-hero">
          <p className="marketing-kicker">KasiTek Agents</p>
          <h1>
            Make room
            <br />
            for better work.
          </h1>
          <p className="marketing-intro">
            Agents for research, support and everyday work. Give them knowledge and tools, then
            start a conversation.
          </p>
          <div className="marketing-actions">
            <a href="/ui/" className="marketing-cta">
              Open console
              <ArrowRight size={18} aria-hidden="true" />
            </a>
          </div>
        </section>

        <section
          id="possibilities"
          className="marketing-possibilities"
          aria-labelledby="agent-flow-title"
        >
          <div className="marketing-section-head">
            <p className="marketing-kicker">Your agents</p>
            <h2 id="agent-flow-title">Set up. Start a conversation.</h2>
          </div>
          <div className="marketing-cards">
            <article>
              <SlidersHorizontal aria-hidden="true" />
              <h3>Define the work</h3>
              <p>Set instructions and choose the tools your agent can use.</p>
            </article>
            <article>
              <BookOpen aria-hidden="true" />
              <h3>Add knowledge</h3>
              <p>Connect approved sources for answers with references.</p>
            </article>
            <article>
              <MessageSquare aria-hidden="true" />
              <h3>Talk to your agent</h3>
              <p>Ask a question, follow the work and review the result.</p>
            </article>
          </div>
        </section>
      </main>

      <footer>
        <span>© {new Date().getFullYear()} KasiTek</span>
        <div className="marketing-footer-links">
          <a href={GITHUB_URL} target="_blank" rel="noreferrer">
            GitHub
            <ArrowUpRight size={14} aria-hidden="true" />
          </a>
          <a href="/ui/">
            Open your workspace
            <ArrowUpRight size={14} aria-hidden="true" />
          </a>
        </div>
      </footer>
    </div>
  );
}
