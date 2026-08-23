# Store memory and indexes in SQLite

Long-term memory and retrieval indexes will use SQLite as their structured source of truth, with FTS5/BM25 for mandatory offline retrieval and JSON or Markdown export for inspection. Branch-scoped Task Plans, Working Notes, and run events remain canonical Pi session entries and are materialized into SQLite only as searchable projections. Storage access stays behind adapters because `node:sqlite` is still experimental; the first release has no embedding or vector dependency but leaves a semantic-retrieval provider extension point.
