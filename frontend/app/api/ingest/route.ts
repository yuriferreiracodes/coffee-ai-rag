// Proxy for POST /ingest (PDFs -> chunks -> embeddings -> Qdrant). Can take a while on first run.
const BACKEND_URL = process.env.BACKEND_URL ?? "http://localhost:8000";

export const dynamic = "force-dynamic";

export async function POST() {
  try {
    const res = await fetch(`${BACKEND_URL}/ingest`, { method: "POST" });
    const text = await res.text();
    // FastAPI returns plain "Internal Server Error" on unhandled exceptions (e.g. bad OpenAI key).
    try {
      JSON.parse(text);
    } catch {
      return Response.json({ detail: `Ingest failed (${res.status}). Check the backend logs.` }, { status: res.status });
    }
    return new Response(text, { status: res.status, headers: { "Content-Type": "application/json" } });
  } catch {
    return Response.json({ detail: "Backend is unreachable." }, { status: 502 });
  }
}
