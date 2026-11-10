"use client";

import { FormEvent, KeyboardEvent, ReactNode, useEffect, useRef, useState } from "react";

type Source = {
  id: number;
  source: string;
  page: number;
  score: number;
  snippet: string;
  content: string;
};
type Message = {
  role: "user" | "assistant";
  content: string;
  sources?: Source[];
  streaming?: boolean;
};
type IngestResult = { files: string[]; pages: number; chunks: number; added: number; skipped_existing: number };
type IngestState =
  | { status: "idle" }
  | { status: "running" }
  | { status: "done"; result: IngestResult }
  | { status: "error"; detail: string };
type StreamEvent =
  | { type: "sources"; sources: Source[] }
  | { type: "token"; content: string }
  | { type: "done"; not_found: boolean }
  | { type: "error"; detail: string };

const MAX_LEN = 1000;

// ---------------------------------------------------------------------------
// Icons (inline SVG, inherit currentColor)
// ---------------------------------------------------------------------------
const svg = (children: ReactNode, size = 20) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    {children}
  </svg>
);
const IconLeaf = () => svg(<><path d="M11 20A7 7 0 0 1 9.8 6.1C15.5 5 17 4.48 19 2c1 2 2 4.18 2 8 0 5.5-4.78 10-10 10Z" /><path d="M2 21c0-3 1.85-5.36 5.08-6C9.5 14.52 12 13 13 12" /></>);
const IconJar = () => svg(<><path d="M8 2h8" /><path d="M9 2v2.8a4 4 0 0 1-1 2.6L7 8.6A4 4 0 0 0 6 11.2V20a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2v-8.8a4 4 0 0 0-1-2.6L16 7.4a4 4 0 0 1-1-2.6V2" /><path d="M6 13h12" /></>);
const IconThermo = () => svg(<path d="M14 4v10.54a4 4 0 1 1-4 0V4a2 2 0 0 1 4 0Z" />);
const IconCup = () => svg(<><path d="M17 8h1a4 4 0 1 1 0 8h-1" /><path d="M3 8h14v9a4 4 0 0 1-4 4H7a4 4 0 0 1-4-4Z" /><line x1="6" x2="6" y1="2" y2="4" /><line x1="10" x2="10" y1="2" y2="4" /><line x1="14" x2="14" y1="2" y2="4" /></>, 26);
const IconArrow = () => svg(<><path d="m5 12 7-7 7 7" /><path d="M12 19V5" /></>, 18);
const IconStop = () => (
  <svg width={14} height={14} viewBox="0 0 24 24" aria-hidden="true"><rect x="5" y="5" width="14" height="14" rx="2" fill="currentColor" /></svg>
);
const IconFile = () => svg(<><path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z" /><path d="M14 2v4a2 2 0 0 0 2 2h4" /></>, 14);
const IconSearch = () => svg(<><circle cx="11" cy="11" r="8" /><path d="m21 21-4.3-4.3" /></>, 14);
const IconDatabase = () => svg(<><ellipse cx="12" cy="5" rx="9" ry="3" /><path d="M3 5v14a9 3 0 0 0 18 0V5" /><path d="M3 12a9 3 0 0 0 18 0" /></>, 15);

const EXAMPLES = [
  { icon: <IconLeaf />, title: "Flavor", question: "What does a 'fruity' flavor mean in coffee?" },
  { icon: <IconJar />, title: "Storage", question: "How should I store coffee beans?" },
  { icon: <IconThermo />, title: "Brewing", question: "What is the ideal water temperature for brewing?" },
];

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
const CITATION_RE = /\[(\d+)\]/g;

function citedIds(text: string): Set<number> {
  return new Set([...text.matchAll(CITATION_RE)].map((m) => Number(m[1])));
}

function prettyName(file: string) {
  return file.replace(/\.pdf$/i, "").replace(/[-_]+/g, " ");
}

/** Read an NDJSON stream line by line and hand each parsed event to `onEvent`. */
async function readNdjson(body: ReadableStream<Uint8Array>, onEvent: (e: StreamEvent) => void) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) if (line.trim()) onEvent(JSON.parse(line));
  }
  if (buffer.trim()) onEvent(JSON.parse(buffer));
}

// ---------------------------------------------------------------------------
// Page
// ---------------------------------------------------------------------------
export default function Home() {
  const [messages, setMessages] = useState<Message[]>([]);
  const [input, setInput] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const bottomRef = useRef<HTMLDivElement>(null);
  const abortRef = useRef<AbortController | null>(null);
  const [ingestState, setIngestState] = useState<IngestState>({ status: "idle" });

  async function runIngest() {
    if (ingestState.status === "running") return;
    setIngestState({ status: "running" });
    try {
      const res = await fetch("/api/ingest", { method: "POST" });
      const data = await res.json();
      if (!res.ok) throw new Error(typeof data.detail === "string" ? data.detail : "Ingest failed.");
      setIngestState({ status: "done", result: data });
      setError((e) => (e?.includes("knowledge base is empty") ? null : e));
    } catch (e) {
      setIngestState({ status: "error", detail: e instanceof Error ? e.message : "Ingest failed." });
    }
  }

  const started = messages.length > 0;
  const waitingFirstEvent = loading && messages[messages.length - 1]?.role === "user";

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [messages, loading]);

  /** Patch the last message (the assistant reply being streamed). */
  function updateLast(fn: (m: Message) => Message) {
    setMessages((ms) => {
      const last = ms[ms.length - 1];
      if (!last || last.role !== "assistant") return ms;
      return [...ms.slice(0, -1), fn(last)];
    });
  }

  async function ask(raw: string) {
    const question = raw.trim();
    if (!question || loading) return;

    setMessages((m) => [...m, { role: "user", content: question }]);
    setInput("");
    setError(null);
    setLoading(true);

    const controller = new AbortController();
    abortRef.current = controller;

    try {
      const res = await fetch("/api/ask/stream", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ question }),
        signal: controller.signal,
      });
      if (!res.ok || !res.body) {
        const data = await res.json().catch(() => ({}));
        throw new Error(typeof data.detail === "string" ? data.detail : "Request failed.");
      }

      await readNdjson(res.body, (event) => {
        switch (event.type) {
          case "sources":
            setMessages((m) => [
              ...m,
              { role: "assistant", content: "", sources: event.sources, streaming: true },
            ]);
            break;
          case "token":
            updateLast((m) => ({ ...m, content: m.content + event.content }));
            break;
          case "done":
            // Not covered by the PDFs -> hide the unrelated chunks.
            updateLast((m) => ({ ...m, streaming: false, sources: event.not_found ? [] : m.sources }));
            break;
          case "error":
            throw new Error(event.detail);
        }
      });
    } catch (e) {
      if (!(e instanceof DOMException && e.name === "AbortError")) {
        setError(e instanceof Error ? e.message : "Something went wrong.");
      }
    } finally {
      updateLast((m) => ({ ...m, streaming: false }));
      abortRef.current = null;
      setLoading(false);
    }
  }

  function onSubmit(e: FormEvent) {
    e.preventDefault();
    ask(input);
  }

  return (
    <main className={`shell ${started ? "is-chat" : "is-empty"}`}>
      <div className="column">
        {!started ? (
          <section className="hero">
            <div className="logo"><IconCup /></div>
            <h1>Coffee <span>Knowledge</span> AI</h1>
            <p className="lead">
              Answers grounded only in the <em>Coffee Survival Guide</em> and the{" "}
              <em>WCR Sensory Lexicon</em> — with every source shown.
            </p>
            <div className="cards">
              {EXAMPLES.map((ex) => (
                <button key={ex.question} className="card" onClick={() => ask(ex.question)}>
                  <span className="card-icon">{ex.icon}</span>
                  <span className="card-title">{ex.title}</span>
                  <span className="card-question">{ex.question}</span>
                </button>
              ))}
            </div>
          </section>
        ) : (
          <header className="topbar">
            <span className="topbar-logo"><IconCup /></span>
            <span className="topbar-title">Coffee Knowledge AI</span>
            <IngestButton state={ingestState} onClick={runIngest} compact />
            <button className="ghost" onClick={() => { abortRef.current?.abort(); setMessages([]); setError(null); }}>
              New chat
            </button>
          </header>
        )}

        {started && (
          <section className="chat" aria-live="polite">
            {messages.map((m, i) =>
              m.role === "user" ? (
                <div key={i} className="bubble user">{m.content}</div>
              ) : (
                <AssistantMessage key={i} message={m} index={i} />
              ),
            )}
            {waitingFirstEvent && (
              <div className="searching">
                <span className="dot" /><span className="dot" /><span className="dot" />
                Searching the documents in Qdrant…
              </div>
            )}
            {error && (
              <div className="error">
                <span>{error}</span>
                {error.includes("knowledge base is empty") && (
                  <IngestButton state={ingestState} onClick={runIngest} />
                )}
              </div>
            )}
            {started && ingestState.status !== "idle" && <IngestStatus state={ingestState} />}
            <div ref={bottomRef} />
          </section>
        )}

        <Composer
          value={input}
          onChange={setInput}
          onSubmit={onSubmit}
          loading={loading}
          onStop={() => abortRef.current?.abort()}
          autoFocus={!started}
        />
        {!started && (
          <>
            <p className="hint">Enter to send · Shift + Enter for a new line</p>
            <div className="kb">
              <div className="kb-text">
                <span className="kb-title"><IconDatabase /> Knowledge base</span>
                <span className="kb-desc">Index the PDFs in <code>data/</code> into Qdrant. Already indexed chunks are skipped.</span>
              </div>
              <IngestButton state={ingestState} onClick={runIngest} />
            </div>
            {ingestState.status !== "idle" && <IngestStatus state={ingestState} />}
          </>
        )}
      </div>
    </main>
  );
}

// ---------------------------------------------------------------------------
// Composer: auto-growing textarea with the send button inside the field
// ---------------------------------------------------------------------------
function Composer(props: {
  value: string;
  onChange: (v: string) => void;
  onSubmit: (e: FormEvent) => void;
  onStop: () => void;
  loading: boolean;
  autoFocus: boolean;
}) {
  const ref = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 200)}px`;
  }, [props.value]);

  function onKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      e.currentTarget.form?.requestSubmit();
    }
  }

  const nearLimit = props.value.length > MAX_LEN * 0.8;

  return (
    <form onSubmit={props.onSubmit} className="composer">
      <textarea
        ref={ref}
        rows={1}
        value={props.value}
        onChange={(e) => props.onChange(e.target.value)}
        onKeyDown={onKeyDown}
        placeholder="Ask something about coffee…"
        maxLength={MAX_LEN}
        autoFocus={props.autoFocus}
        aria-label="Your question"
      />
      {nearLimit && <span className="counter">{props.value.length}/{MAX_LEN}</span>}
      {props.loading ? (
        <button type="button" className="send stop" onClick={props.onStop} aria-label="Stop generating">
          <IconStop />
        </button>
      ) : (
        <button type="submit" className="send" disabled={!props.value.trim()} aria-label="Send">
          <IconArrow />
        </button>
      )}
    </form>
  );
}

// ---------------------------------------------------------------------------
// Assistant answer + RAG transparency
// ---------------------------------------------------------------------------
function AssistantMessage({ message, index }: { message: Message; index: number }) {
  const [highlight, setHighlight] = useState<number | null>(null);
  const detailsRef = useRef<HTMLDetailsElement>(null);
  const sources = message.sources ?? [];
  const cited = citedIds(message.content);
  const anchor = (id: number) => `src-${index}-${id}`;

  function jumpTo(id: number) {
    if (detailsRef.current) detailsRef.current.open = true;
    document.getElementById(anchor(id))?.scrollIntoView({ behavior: "smooth", block: "center" });
    setHighlight(id);
    setTimeout(() => setHighlight(null), 1600);
  }

  // Split "... text [1] more [2]" into text + clickable citation badges.
  const parts = message.content.split(/(\[\d+\])/g).map((part, i) => {
    const m = part.match(/^\[(\d+)\]$/);
    const id = m ? Number(m[1]) : null;
    if (id && sources.some((s) => s.id === id)) {
      return (
        <button key={i} className="cite" onClick={() => jumpTo(id)} title={`Jump to source ${id}`}>
          {id}
        </button>
      );
    }
    return <span key={i}>{part}</span>;
  });

  // Unique documents among the cited chunks (fallback: all retrieved chunks).
  const used = sources.filter((s) => cited.size === 0 || cited.has(s.id));
  const docs = Object.entries(
    used.reduce<Record<string, number[]>>((acc, s) => {
      const pages = (acc[s.source] ??= []);
      if (!pages.includes(s.page)) pages.push(s.page);
      return acc;
    }, {}),
  );

  return (
    <div className="answer">
      <div className="bubble assistant">
        {parts}
        {message.streaming && <span className="caret" />}
      </div>

      {!message.streaming && docs.length > 0 && (
        <div className="docs-used">
          <span className="label">Documents used</span>
          {docs.map(([file, pages]) => (
            <span key={file} className="doc-chip">
              <IconFile /> {prettyName(file)}
              <span className="pages">p. {pages.sort((a, b) => a - b).join(", ")}</span>
            </span>
          ))}
        </div>
      )}

      {sources.length > 0 && (
        <details className="retrieval" ref={detailsRef}>
          <summary>
            <IconSearch /> Retrieved from Qdrant <span className="count">{sources.length} chunks</span>
          </summary>
          <ol className="chunks">
            {sources.map((s) => (
              <SourceCard
                key={s.id}
                s={s}
                id={anchor(s.id)}
                cited={cited.has(s.id)}
                highlight={highlight === s.id}
              />
            ))}
          </ol>
        </details>
      )}
    </div>
  );
}

function SourceCard({ s, id, cited, highlight }: { s: Source; id: string; cited: boolean; highlight: boolean }) {
  const [expanded, setExpanded] = useState(false);
  const pct = Math.max(0, Math.min(100, Math.round(s.score * 100)));
  const full = s.content ?? s.snippet;
  const truncated = full.length > s.snippet.length;

  return (
    <li id={id} className={`chunk ${highlight ? "flash" : ""}`}>
      <div className="chunk-head">
        <span className="chunk-id">{s.id}</span>
        <span className="chunk-file">{prettyName(s.source)}</span>
        <span className="chunk-page">page {s.page}</span>
        {cited && <span className="tag">cited</span>}
      </div>
      <div className="score" title={`Cosine similarity ${s.score}`}>
        <div className="score-bar"><div style={{ width: `${pct}%` }} /></div>
        <span>{s.score.toFixed(3)}</span>
      </div>
      <blockquote>{expanded ? full : s.snippet}{!expanded && truncated && "…"}</blockquote>
      {truncated && (
        <button className="link" onClick={() => setExpanded((v) => !v)}>
          {expanded ? "Show less" : "Show full chunk"}
        </button>
      )}
    </li>
  );
}

// ---------------------------------------------------------------------------
// Ingest: PDFs -> chunks -> embeddings -> Qdrant
// ---------------------------------------------------------------------------
function IngestButton({ state, onClick, compact }: { state: IngestState; onClick: () => void; compact?: boolean }) {
  const running = state.status === "running";
  return (
    <button
      className={compact ? "ghost ingest-btn" : "ingest-btn primary"}
      onClick={onClick}
      disabled={running}
      title="Index the PDFs into Qdrant"
    >
      {running ? <span className="spinner" /> : <IconDatabase />}
      {running ? "Ingesting…" : compact ? "Ingest" : "Ingest PDFs"}
    </button>
  );
}

function IngestStatus({ state }: { state: IngestState }) {
  if (state.status === "running") {
    return <p className="ingest-status">Reading PDFs, creating embeddings and storing them in Qdrant…</p>;
  }
  if (state.status === "error") {
    return <p className="ingest-status is-error">{state.detail}</p>;
  }
  if (state.status === "done") {
    const r = state.result;
    return (
      <p className="ingest-status is-ok">
        <strong>Ready.</strong> {r.files.length} files · {r.pages} pages · {r.chunks} chunks ·{" "}
        {r.added} new · {r.skipped_existing} already indexed
      </p>
    );
  }
  return null;
}
