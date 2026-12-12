# Rules for this project

Coffee RAG is a small Retrieval-Augmented Generation app for learning. You ask coffee questions in a chat UI, and the answers come only from the PDFs in `data/`, with sources and page numbers.
The backend is FastAPI + LangChain (Python, managed with `uv`). The frontend is Next.js 15 (TypeScript). The vector database is Qdrant. The README explains how to run it.

## Code

- Keep the code simple, clean and easy to read. This is a learning project: clarity beats cleverness.
- The whole RAG pipeline lives in `backend/app/rag.py`, with a comment for each step. Keep it in one file and keep the comments up to date.
- `backend/app/main.py` holds only the FastAPI endpoints. The Next.js routes in `frontend/app/api/` only proxy to the backend.
- Avoid duplicate code and unnecessary complexity. Remove unused code and dependencies.
- Check FastAPI validation, API contracts (`/ask`, `/ask/stream`, `/ingest`), error handling, security and performance.

## RAG rules

- Answers come only from the retrieved chunks. Do not weaken the system prompt rule "answer ONLY from context".
- When the context has no answer, the model replies with the `NOT_FOUND` sentence, and the backend returns it without sources. Keep both in sync.
- Chunk IDs are deterministic (`uuid5` of file name + page + chunk text), so re-ingesting adds no duplicates. Do not change how the ID is built without a reason.
- Changing the embedding model, `CHUNK_SIZE` or `CHUNK_OVERLAP` needs `docker compose down -v` and a new ingest. Say so in the pull request.

## Design

The design is editorial and calm: cream background, deep green as the identity color, caramel for details.
All colors live as CSS variables in `frontend/app/globals.css`. Use them; do not hardcode new colors. Do not add CSS or UI libraries.

## Dependencies

- Python dependencies are managed with `uv`: use `uv add` / `uv remove`, never `pip install`.
- Commit `pyproject.toml` and `uv.lock` together. The Docker image installs with `uv sync --locked`, so the build fails if the lockfile is out of date.

## Before a pull request

Run the checks. They must pass.

```bash
cd backend && uv sync --locked && uv run python -c "import app.main"
cd frontend && npm run build
```

If you change the pipeline or the endpoints, also test it end to end with `docker compose up --build`, `POST /ingest` and a few questions in the chat.

## Pull requests

- Open every pull request against `main`.
- One pull request does one thing.
- Link the issue it solves (`Closes #<number>`).
- Write every pull request description with this template:

```markdown
## Why
Explain why this change is needed.

## Changes
Describe what was implemented.

## Acceptance Criteria
- Given: Initial context.
- When: An action occurs.
- Then: Expected behavior.

## Testing
Describe how the change was validated.

## Impact
Describe affected services and potential risks.
```

## Commits

- Write the title in English, in the imperative: "Add ...", "Fix ...".
- In the body, say why you made the change.

## Cost

- `/ingest` and `/ask` call the real OpenAI API. They cost money.
- Ingest only when the PDFs, the chunking or the embedding model change.

## Secrets

- Never commit `.env` or any key.
- `OPENAI_API_KEY` stays on the backend. Never send it to the browser.
