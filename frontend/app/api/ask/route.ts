// Server-side proxy: the browser calls /api/ask on Next.js, Next.js calls FastAPI.
// This avoids CORS and lets us use the internal Docker hostname (http://backend:8000).
const BACKEND_URL = process.env.BACKEND_URL ?? "http://localhost:8000";

export async function POST(req: Request) {
  try {
    const res = await fetch(`${BACKEND_URL}/ask`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: await req.text(),
    });
    return new Response(await res.text(), {
      status: res.status,
      headers: { "Content-Type": "application/json" },
    });
  } catch {
    return Response.json({ detail: "Backend is unreachable." }, { status: 502 });
  }
}
