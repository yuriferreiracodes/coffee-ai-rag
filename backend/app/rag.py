"""
The whole RAG pipeline lives in this file.

    PDF -> Chunking -> Embeddings -> Qdrant -> Similarity Search -> LLM -> Answer

  INGEST (offline, run once):  load_pdfs -> split_into_chunks -> ingest()
  ASK    (online, per query):  ask() = retrieve -> build prompt -> call LLM
"""

import os
import re
import uuid
from pathlib import Path
from typing import Iterator

from langchain_community.document_loaders import PyPDFLoader
from langchain_core.documents import Document
from langchain_core.output_parsers import StrOutputParser
from langchain_core.prompts import ChatPromptTemplate
from langchain_openai import ChatOpenAI, OpenAIEmbeddings
from langchain_qdrant import QdrantVectorStore
from langchain_text_splitters import RecursiveCharacterTextSplitter
from qdrant_client import QdrantClient
from qdrant_client.models import Distance, VectorParams

# --- Settings (from environment variables) ---------------------------------
DATA_DIR = Path(os.getenv("DATA_DIR", "./data"))
QDRANT_URL = os.getenv("QDRANT_URL", "http://localhost:6333")
COLLECTION = os.getenv("QDRANT_COLLECTION", "coffee_docs")
EMBEDDING_MODEL = os.getenv("OPENAI_EMBEDDING_MODEL", "text-embedding-3-small")
CHAT_MODEL = os.getenv("OPENAI_CHAT_MODEL", "gpt-4o-mini")

CHUNK_SIZE = 1000  # characters per chunk
CHUNK_OVERLAP = 200  # characters shared between neighbour chunks (keeps context at the edges)
TOP_K = 3  # how many chunks we send to the LLM

# The LLM is told to reply with exactly this sentence when the context has no answer.
NOT_FOUND = "I couldn't find information about that in the coffee documents."

# --- Clients (OPENAI_API_KEY is read automatically from the environment) ---
embeddings = OpenAIEmbeddings(model=EMBEDDING_MODEL)  # text -> vector
llm = ChatOpenAI(model=CHAT_MODEL, temperature=0)  # temperature 0 = stick to the facts
qdrant = QdrantClient(url=QDRANT_URL)


def get_vector_store() -> QdrantVectorStore:
    """LangChain wrapper around a Qdrant collection: embeds text for us on add/search."""
    return QdrantVectorStore(client=qdrant, collection_name=COLLECTION, embedding=embeddings)


# ============================================================================
# INGEST
# ============================================================================


# Real-world PDFs are messy. The Coffee Survival Guide uses a custom font whose
# ligatures, digits and some punctuation come out as "private use" Unicode characters
# (e.g. "rst" instead of "first"). This table maps them back - found by inspecting
# the extracted text. Garbage in = garbage embeddings out, so cleaning matters.
GLYPH_FIXES = {
    "": "fi",
    "": "fi",
    "": "fl",
    "": ".",
    "": ":",
    **{chr(0xE03A + i): str(i + 1) for i in range(7)},  # .. -> digits 1..7
}


def clean_text(text: str) -> str:
    for bad, good in GLYPH_FIXES.items():
        text = text.replace(bad, good)
    text = re.sub(r"[ \t]+", " ", text)  # layout mode pads columns with many spaces
    text = re.sub(r"\n\s*\n+", "\n\n", text)  # collapse runs of blank lines
    return text.strip()


def load_pdfs() -> list[Document]:
    """STEP 1 - Load: every PDF page becomes one LangChain Document (text + metadata)."""
    pdf_paths = sorted(DATA_DIR.glob("*.pdf"))
    if not pdf_paths:
        raise ValueError(f"No PDF files found in {DATA_DIR}. Download them into data/ first.")

    pages: list[Document] = []
    for path in pdf_paths:
        # "layout" mode uses glyph positions to rebuild words. The default "plain" mode
        # returns "d i f f e r e n c e" for the Coffee Survival Guide.
        for page in PyPDFLoader(str(path), extraction_mode="layout").load():
            page.page_content = clean_text(page.page_content)
            if not page.page_content:
                continue  # skip blank pages (covers, images only)
            # Keep only the metadata we need. PyPDFLoader pages are 0-based, humans count from 1.
            page.metadata = {"source": path.name, "page": page.metadata.get("page", 0) + 1}
            pages.append(page)
    return pages


def split_into_chunks(pages: list[Document]) -> list[Document]:
    """
    STEP 2 - Chunk: pages are too big/unfocused to embed well, so we cut them into
    smaller overlapping pieces. The splitter tries paragraph -> line -> word breaks
    before cutting mid-word. Each chunk keeps its page's metadata (source + page).
    """
    splitter = RecursiveCharacterTextSplitter(chunk_size=CHUNK_SIZE, chunk_overlap=CHUNK_OVERLAP)
    return splitter.split_documents(pages)


def chunk_id(chunk: Document) -> str:
    """
    Deterministic ID: the same chunk text from the same file/page ALWAYS gets the same UUID.
    This is how we avoid duplicates - re-ingesting produces IDs that already exist in Qdrant.
    """
    key = f"{chunk.metadata['source']}|{chunk.metadata['page']}|{chunk.page_content}"
    return str(uuid.uuid5(uuid.NAMESPACE_URL, key))


def ensure_collection() -> None:
    """Create the Qdrant collection on first run. Vector size must match the embedding model."""
    if qdrant.collection_exists(COLLECTION):
        return
    vector_size = len(embeddings.embed_query("dimension probe"))  # 1536 for text-embedding-3-small
    qdrant.create_collection(
        collection_name=COLLECTION,
        # COSINE = compare vectors by angle -> "how similar is the meaning"
        vectors_config=VectorParams(size=vector_size, distance=Distance.COSINE),
    )


def ingest() -> dict:
    """STEPS 1-4: PDF -> chunks -> embeddings -> stored in Qdrant (skipping existing chunks)."""
    pages = load_pdfs()
    chunks = split_into_chunks(pages)
    ensure_collection()

    # dict removes identical chunks inside this run (same id = same content)
    chunks_by_id = {chunk_id(c): c for c in chunks}

    # Ask Qdrant which IDs it already has, so we don't pay to embed them again.
    existing = qdrant.retrieve(COLLECTION, ids=list(chunks_by_id), with_payload=False, with_vectors=False)
    existing_ids = {str(point.id) for point in existing}
    new_chunks = {i: c for i, c in chunks_by_id.items() if i not in existing_ids}

    if new_chunks:
        # STEP 3 + 4 - Embed + Store: LangChain calls OpenAI embeddings for each chunk
        # and upserts vector + text + metadata into Qdrant under our deterministic IDs.
        get_vector_store().add_documents(list(new_chunks.values()), ids=list(new_chunks.keys()))

    return {
        "files": sorted({p.metadata["source"] for p in pages}),
        "pages": len(pages),
        "chunks": len(chunks_by_id),
        "added": len(new_chunks),
        "skipped_existing": len(existing_ids),
    }


# ============================================================================
# ASK
# ============================================================================

PROMPT = ChatPromptTemplate.from_messages(
    [
        (
            "system",
            "You are a helpful coffee assistant. Answer the question using ONLY the context below.\n"
            "Do not use outside knowledge. Cite the context blocks you used, like [1] or [2].\n"
            "If the context does not contain the answer, reply exactly with: {not_found}\n\n"
            "Context:\n{context}",
        ),
        ("human", "{question}"),
    ]
)

# LCEL chain: fill the prompt -> send to the chat model -> get plain text back
answer_chain = PROMPT | llm | StrOutputParser()


def format_context(docs: list[Document]) -> str:
    """Number each chunk so the LLM can cite it and we can map citations to sources."""
    return "\n\n".join(
        f"[{i}] ({d.metadata['source']}, page {d.metadata['page']})\n{d.page_content}"
        for i, d in enumerate(docs, start=1)
    )


def retrieve(question: str) -> list[tuple[Document, float]]:
    """STEP 5 - Similarity search: embed the question and find the TOP_K closest chunks.
    Score = cosine similarity (closer to 1.0 = more similar meaning)."""
    if not qdrant.collection_exists(COLLECTION):
        raise ValueError("The knowledge base is empty. Call POST /ingest first.")
    return get_vector_store().similarity_search_with_score(question, k=TOP_K)


def build_sources(results: list[tuple[Document, float]]) -> list[dict]:
    """What the UI shows for transparency: which chunks Qdrant returned and how similar they are."""
    return [
        {
            "id": i,
            "source": doc.metadata["source"],
            "page": doc.metadata["page"],
            "score": round(score, 3),
            "snippet": doc.page_content[:300],
            "content": doc.page_content,
        }
        for i, (doc, score) in enumerate(results, start=1)
    ]


def _chain_input(question: str, results: list[tuple[Document, float]]) -> dict:
    docs = [doc for doc, _ in results]
    return {"context": format_context(docs), "question": question, "not_found": NOT_FOUND}


def ask(question: str) -> dict:
    results = retrieve(question)

    # STEP 6 - Generate: give the LLM the question + retrieved chunks (the "augmented" part).
    answer = answer_chain.invoke(_chain_input(question, results)).strip()

    # Question not covered by the PDFs -> don't show unrelated sources.
    if NOT_FOUND in answer:
        return {"answer": NOT_FOUND, "sources": []}
    return {"answer": answer, "sources": build_sources(results)}


def ask_stream(question: str, results: list[tuple[Document, float]]) -> Iterator[dict]:
    """
    Same as ask(), but yields events so the UI can render the answer token by token:
      sources -> token* -> done   (or error if the LLM call fails midway)
    Sources are sent first: the UI shows what Qdrant retrieved before the LLM finishes.
    """
    yield {"type": "sources", "sources": build_sources(results)}
    answer = ""
    try:
        for token in answer_chain.stream(_chain_input(question, results)):
            answer += token
            yield {"type": "token", "content": token}
    except Exception as e:  # noqa: BLE001 - surface any LLM failure to the client
        yield {"type": "error", "detail": f"LLM error: {e}"}
        return
    yield {"type": "done", "not_found": NOT_FOUND in answer}
