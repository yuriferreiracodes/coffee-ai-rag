"""HTTP layer only. All RAG logic is in rag.py."""

import json

import openai

from fastapi import FastAPI, HTTPException
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field

from app import rag

app = FastAPI(title="Coffee RAG API")


class AskRequest(BaseModel):
    question: str = Field(min_length=1, max_length=1000)


@app.get("/health")
def health():
    return {"status": "ok"}


@app.post("/ingest")
def ingest():
    """PDFs in data/ -> chunks -> embeddings -> Qdrant. Safe to call many times."""
    try:
        return rag.ingest()
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    except openai.AuthenticationError:
        raise HTTPException(status_code=401, detail="Invalid OPENAI_API_KEY. Set a real key in .env and restart the backend.")
    except openai.OpenAIError as e:
        raise HTTPException(status_code=502, detail=f"OpenAI error: {e}")


@app.post("/ask")
def ask(body: AskRequest):
    """Question -> top 3 chunks from Qdrant -> LLM answer with sources."""
    try:
        return rag.ask(body.question)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))


@app.post("/ask/stream")
def ask_stream(body: AskRequest):
    """Same as /ask, streamed as NDJSON events: sources -> token* -> done."""
    try:
        # Retrieve before opening the stream so "knowledge base empty" is still a proper 400.
        results = rag.retrieve(body.question)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    except openai.AuthenticationError:
        raise HTTPException(status_code=401, detail="Invalid OPENAI_API_KEY. Set a real key in .env and restart the backend.")
    except openai.OpenAIError as e:
        raise HTTPException(status_code=502, detail=f"OpenAI error: {e}")

    def events():
        for event in rag.ask_stream(body.question, results):
            yield json.dumps(event) + "\n"

    return StreamingResponse(events(), media_type="application/x-ndjson")
