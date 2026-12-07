# One Postgres with pgvector, in place of ChromaDB

**Status (2026-12-07): pgvector is available but not used yet.** No code stores or searches vectors, and no migration
enables the `vector` extension; the server's health check only reports whether the database offers it, and answers
unavailable when it doesn't. Warden matches Findings by Rule and exact data (a secret's pattern, a Dependency's name
and version against an advisory), not by similarity, so no search has needed it so far. The requirement stays, so a
later search needs no new database (idea: #1197).

Warden keeps all its data in one Postgres database (its own Cloud SQL instance), with pgvector for search.
Patch used ChromaDB, but only in its `rag/` search; Vouch already used Postgres and the LangGraph Postgres
checkpointer. One database means one backup, one access model per Team, and joins between Findings, Verdicts and
evidence. Agent traces stay in Langfuse Cloud; evidence for a flagged Agent session is copied into Postgres, since
Langfuse's free tier keeps data only for a limited time. (Superseded in part by ADR 0007: Agent events now reach
Warden through its own hook, not Langfuse.) Large files stay in Cloud Storage.

## Considered Options

- Keep ChromaDB beside Postgres: two stores to run and keep in step, for search alone.
- Self-host Langfuse: brings its own Postgres, ClickHouse and Redis.
