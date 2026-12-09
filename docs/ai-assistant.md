# Docnity AI health assistant (RAG)

Patients chat in the app's Docnity AI screen. The built-in guide answers app
questions instantly; health questions, and anything the guide does not know, go
to this module, which answers from admin-uploaded PDFs with Gemini, asks
follow-up questions, and suggests Docnity services the patient can open and
book.

## How a message is answered

```
App ──POST /api/v1/ai/chat {message, conversationId}──▶ ai.chat.service
  1. guardrails     emergency → "call 112/108" (no model call)
                    coding / maths / images / jailbreaks → polite refusal
  2. retrieval      embed (gemini-embedding-2, 768d) → top-k chunks
                    pgvector HNSW if installed, else in-memory cosine
  3. generation     Gemini (gemini-3.5-flash, then each GEMINI_FALLBACK_MODEL in turn,
                    default gemini-3.5-flash-lite)
                    JSON output: reply, stage, followUps, suggestedServices, usedSources
  4. validation     service refs checked against the live catalogue
                    (specialities, home-care services, lab tests) → service cards
  5. storage        ai_conversations / ai_messages (deleted with the user)
```

Stages: `CLARIFYING` (asks 1–2 questions, offers quick replies) →
`SUGGESTING` (summary, self-care, warning signs, 1–3 services), plus `INFO`,
`EMERGENCY` and `OUT_OF_SCOPE`. Service cards carry `kind` + `id`, which the app
opens with the same pages as `/open-service/:kind/:id` links.

## History, retries and leads

- The app sends a `clientMessageId` with each message. A repeated id (retry,
  double tap) returns the stored answer; a repeat while the first is still
  being answered waits for it. Gemini is never asked twice for one message.
- Leaving and reopening the chat shows it from memory; after an app restart
  the latest chat from the last 24 hours is loaded from
  `/ai/conversations/:id`. The history sheet (clock icon) lists all chats.
- With each Gemini answer the model also returns `insights`: only what the
  patient stated (symptoms, conditions, duration, severity, who it is for,
  age, city, address, preferred time, a summary). They are merged onto the
  conversation and shown in Admin, AI Health Assistant, Patient chats.
- When the assistant suggests a service (and "Create leads from AI chats" is
  on), `raiseLead()` raises or updates a CRM lead with trigger `AI_CHAT`.

## Endpoints

| Method | Path | Who |
| --- | --- | --- |
| GET | `/api/v1/ai/status` | patient |
| POST | `/api/v1/ai/chat` | patient (12/min burst; Gemini answers per 24 h set by the admin, default 50; free replies do not count) |
| GET/DELETE | `/api/v1/ai/conversations[/:id]` | patient (own only) |
| GET | `/api/v1/ai/admin/status` | admin, module `ai_assistant` READ |
| GET/PUT | `/api/v1/ai/admin/settings` | READ / WRITE |
| GET/POST | `/api/v1/ai/admin/documents` (multipart `file`, `title`, `category`) | READ / WRITE |
| GET/PATCH/DELETE | `/api/v1/ai/admin/documents/:id` | READ / WRITE / DELETE grant |
| POST | `/api/v1/ai/admin/documents/:id/reindex` | WRITE |
| GET | `/api/v1/ai/admin/conversations[/:id]` | READ: every patient chat with insights and lead |
| POST | `/api/v1/ai/admin/search`, `/api/v1/ai/admin/playground` | READ (change nothing) |

## Setup

1. **Gemini key with billing.** Set `GEMINI_API_KEY` in the server `.env`
   (and in docker-compose's environment if you deploy with it). The key must be
   on a Google AI Studio project with billing/credits: a key whose credits are
   depleted returns "prepayment credits are depleted" and the assistant reports
   itself unavailable (the app then falls back to its guide).
2. **Migrate.** Applied to the live database on 2026-11-28. The live
   database's `_prisma_migrations` history is incomplete (many old migrations
   unrecorded, one stuck entry), so **do not run `prisma migrate deploy`**
   there. For a fresh database, `migrate deploy` is fine. Otherwise use
   `node scripts/apply-named-migrations.cjs [--dry-run] <migration_name>…`,
   which applies only the named migrations, each atomically with its history row.
3. **pgvector (recommended, optional).** On the Postgres 16 server:
   ```sh
   sudo apt install postgresql-16-pgvector
   sudo -u postgres psql -d docnity -c 'CREATE EXTENSION IF NOT EXISTS vector;'
   ```
   Restart the API. At start-up it detects the extension and builds an HNSW
   index on `embedding::vector(768)`; the admin page shows "Search: pgvector".
   Without it, search runs in memory, which is fine up to a few tens of
   thousands of chunks.
4. **Node ≥ 20.16** (pdf-parse/pdfjs). `node:20-alpine` qualifies.
5. **Feed knowledge.** Admin panel → Services & Clinical → AI Health Assistant
   → upload PDFs (≤ 10 MB each; scanned PDFs are read by Gemini). Indexing runs
   in the background; use Test retrieval and Test playground to check answers.
6. **Grant access.** Roles & Access → give team roles "AI Health Assistant"
   view or edit; deleting needs the role's delete grant.

Changing `AI_EMBEDDING_DIMENSIONS` or `GEMINI_EMBEDDING_MODEL` after indexing
needs a re-index of every document (and, with pgvector, dropping
`ai_knowledge_chunks_embedding_hnsw` so it is rebuilt at the new size).

## Tests

`npm run test:ai` — guardrails, chunking, prompt/response parsing, Gemini
client (retries, fallback, billing errors), chat flow with a fake Gemini,
access rules, and PDF extraction (text and scanned) under plain Node.
