// Schema of the post database. The version is kept in PRAGMA user_version.
// Add a new migration at the end; never change one that has shipped.

/**
 * @typedef {object} Migration
 * @property {number} version   the user_version after this migration ran
 * @property {string} sql       run in one transaction together with the version bump
 */

/** @type {ReadonlyArray<Migration>} */
export const MIGRATIONS = Object.freeze([
  {
    version: 1,
    sql: `
      CREATE TABLE posts (
        source     TEXT    NOT NULL CHECK (source IN ('bluesky', 'mastodon', 'hackernews', 'feed')),
        id         TEXT    NOT NULL CHECK (length(id) BETWEEN 1 AND 512),
        url        TEXT    NOT NULL,
        author     TEXT    NOT NULL,
        text       TEXT    NOT NULL,
        created_at TEXT    NOT NULL,
        lang       TEXT,
        likes      INTEGER NOT NULL DEFAULT 0,
        reposts    INTEGER NOT NULL DEFAULT 0,
        replies    INTEGER NOT NULL DEFAULT 0,
        links      TEXT    NOT NULL DEFAULT '[]',
        tags       TEXT    NOT NULL DEFAULT '[]',
        PRIMARY KEY (source, id)
      );
      CREATE INDEX posts_created ON posts (created_at, source, id);
      CREATE INDEX posts_likes ON posts (likes, created_at);
      CREATE INDEX posts_author ON posts (lower(author));
      CREATE TABLE post_tags (
        source TEXT NOT NULL,
        id     TEXT NOT NULL,
        tag    TEXT NOT NULL,
        PRIMARY KEY (source, id, tag),
        FOREIGN KEY (source, id) REFERENCES posts (source, id) ON DELETE CASCADE
      );
      CREATE INDEX post_tags_tag ON post_tags (tag, source, id);
    `,
  },
]);

/** The version this program writes and understands. */
export const SCHEMA_VERSION = MIGRATIONS[MIGRATIONS.length - 1].version;
