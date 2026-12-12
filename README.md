# ☕ Coffee RAG

A minimal **Retrieval-Augmented Generation** app for learning. Ask coffee questions in a chat UI; answers come **only** from two PDFs, with sources and page numbers.

```
                 INGEST (POST /ingest)                              ASK (POST /ask)
 ┌──────┐   ┌──────────┐   ┌────────────┐   ┌────────┐     ┌──────────┐   ┌────────┐   ┌─────┐
 │ PDFs │ → │ Chunking │ → │ Embeddings │ → │ Qdrant │ ←── │ Question │   │ Top 3  │ → │ LLM │ → Answer + sources
 └──────┘   └──────────┘   └────────────┘   └────────┘     │ embedded │ → │ chunks │   └─────┘
 PyPDFLoader  1000 chars    OpenAI            vectors +    └──────────┘   └────────┘   gpt-4o-mini
              200 overlap   text-embedding-   text +       similarity search           "answer ONLY
                            3-small           metadata     (cosine)                     from context"
```

## Stack

| Layer      | Tech                                          |
|------------|-----------------------------------------------|
| Frontend   | Next.js 15 + TypeScript (`frontend/`)         |
| Backend    | FastAPI + LangChain (`backend/`), managed with [uv](https://docs.astral.sh/uv/) |
| Vector DB  | Qdrant                                        |
| AI         | OpenAI embeddings + chat                      |
| Infra      | Docker Compose                                |

## Project layout

```
coffee-ai-rag/
├── docker-compose.yml
├── .env.example
├── data/                     ← put the PDFs here
├── backend/
│   ├── pyproject.toml        ← Python dependencies (uv)
│   ├── uv.lock               ← exact pinned versions
│   ├── app/rag.py            ← the whole RAG pipeline (start reading here)
│   └── app/main.py           ← FastAPI endpoints
└── frontend/
    ├── app/page.tsx          ← chat UI
    ├── app/api/ask/route.ts         ← proxy from Next.js to FastAPI
    └── app/api/ask/stream/route.ts  ← streaming proxy (NDJSON)
```

## Setup

**1. API key**

```bash
cp .env.example .env
# edit .env and set OPENAI_API_KEY
```

**2. Download the PDFs into `data/`**

- Coffee Survival Guide — https://canadianbaristainstitute.com/pages/coffee-survival-guide
- WCR Sensory Lexicon — https://worldcoffeeresearch.org/resources/sensory-lexicon

Any file name works, as long as it ends in `.pdf`. File names appear as the "source" in answers.

**3. Start everything**

```bash
docker compose up --build
```

| Service  | URL                                  |
|----------|--------------------------------------|
| Chat UI  | http://localhost:3000                |
| API docs | http://localhost:8000/docs           |
| Qdrant   | http://localhost:6333/dashboard      |

**4. Ingest the PDFs (once)**

```bash
curl -X POST http://localhost:8000/ingest
```

```json
{ "files": ["..."], "pages": 70, "chunks": 180, "added": 180, "skipped_existing": 0 }
```

**5. Ask questions** at http://localhost:3000, or:

```bash
curl -X POST http://localhost:8000/ask \
  -H "Content-Type: application/json" \
  -d '{"question": "What does a fruity flavor mean?"}'
```

The chat UI uses the streaming version, which returns NDJSON events (`sources` → `token`… → `done`):

```bash
curl -N -X POST http://localhost:8000/ask/stream \
  -H "Content-Type: application/json" \
  -d '{"question": "How should I store coffee beans?"}'
```

## How it works

All logic is in [`backend/app/rag.py`](backend/app/rag.py), with comments for each step.

1. **Load** — `PyPDFLoader` turns each PDF page into a `Document` (text + `{source, page}`).
2. **Chunk** — `RecursiveCharacterTextSplitter` cuts pages into ~1000-char pieces with 200 chars of overlap, so no idea gets lost at a boundary.
3. **Embed** — `OpenAIEmbeddings` turns each chunk into a 1536-number vector that represents its meaning.
4. **Store** — `QdrantVectorStore` saves vector + text + metadata in Qdrant.
5. **Retrieve** — the question is embedded the same way; Qdrant returns the 3 chunks with the closest vectors (cosine similarity).
6. **Generate** — the chunks are numbered and placed in the prompt. The LLM is told to answer only from them and cite `[1]`, `[2]`...

### Questions not covered by the PDFs

The system prompt tells the model to reply with a fixed sentence when the context does not contain the answer. The backend detects that sentence and returns it **without sources**, so the UI doesn't show unrelated chunks. Try: *"Who won the 2018 World Cup?"*

### No duplicate vectors on re-ingest

Each chunk gets a **deterministic UUID** built from `file name + page + chunk text` (`uuid5`). Before embedding, the backend asks Qdrant which IDs already exist and only embeds the new ones. Run `/ingest` twice: the second time shows `"added": 0`, and no OpenAI cost.

If you change a PDF or the chunk size, old chunks stay in Qdrant. To start clean:

```bash
docker compose down -v   # -v deletes the Qdrant volume
```

## Configuration

Set in `.env`:

| Variable                 | Default                  |
|--------------------------|--------------------------|
| `OPENAI_API_KEY`         | — (required)             |
| `OPENAI_CHAT_MODEL`      | `gpt-4o-mini`            |
| `OPENAI_EMBEDDING_MODEL` | `text-embedding-3-small` |

Changing the embedding model requires `docker compose down -v` + re-ingest: vectors from different models can't be compared.

## Ideas to experiment with

- Change `CHUNK_SIZE` / `CHUNK_OVERLAP` / `TOP_K` in `rag.py` and compare answers.
- Look at the `score` of each source in the UI: how high is it for good vs. bad matches?
- Open the Qdrant dashboard and browse the stored points (payload = text + metadata).
- Add a minimum score threshold to drop weak matches before calling the LLM.
- Stream the answer token by token (`answer_chain.stream(...)`).

## Running without Docker (optional)

Requires [uv](https://docs.astral.sh/uv/getting-started/installation/) (`curl -LsSf https://astral.sh/uv/install.sh | sh`).

```bash
docker compose up qdrant -d

cd backend
uv sync                       # creates .venv and installs the locked deps
export OPENAI_API_KEY=sk-... DATA_DIR=../data
uv run uvicorn app.main:app --reload

cd ../frontend
npm install && npm run dev
```

### Managing Python dependencies

```bash
cd backend
uv add <package>       # add a dependency (updates pyproject.toml + uv.lock)
uv remove <package>    # remove a dependency
uv lock --upgrade      # upgrade all deps within the allowed ranges
```

Commit both `pyproject.toml` and `uv.lock`. The Docker image installs with `uv sync --locked`, so the build fails if the lockfile is out of date.
