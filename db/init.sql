CREATE TABLE IF NOT EXISTS links (
    code VARCHAR(20) PRIMARY KEY,
    original_url TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    clicks INTEGER NOT NULL DEFAULT 0,
    CHECK (clicks >= 0),
    CHECK (code ~ '^[a-zA-Z0-9_-]{3,20}$')
);