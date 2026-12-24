// The post store on node:sqlite. Public entry point: openStore(path).
// Contracts: docs/contracts.md section 7 and src/contracts.js (Store, SearchQuery).

import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  CollectorError, ConfigError, SOURCES, ValidationError, validatePost,
} from '../contracts.js';
import { MIGRATIONS, SCHEMA_VERSION } from './schema.js';
import {
  POST_COLUMNS, buildWhere, fail, isoTime, nonEmptyText, normaliseSearch, orderBy, rowToPost,
  MAX_TEXT_ARG,
} from './query.js';

export { SEARCH_LIMITS } from './query.js';

/** @typedef {import('../contracts.js').Post} Post */
/** @typedef {import('../contracts.js').Store} Store */
/** @typedef {import('../contracts.js').SourceName} SourceName */

/**
 * Opens (and creates or migrates) the database.
 * `':memory:'` gives a temporary database. A newer schema than this program
 * knows is refused, so an old program never writes into a new layout.
 * @param {string} path
 * @returns {Store}
 */
export function openStore(path) {
  if (typeof path !== 'string' || path === '') throw new ConfigError('database path must be a non-empty string');
  const memory = path === ':memory:';
  if (!memory) mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
    if (!memory) db.exec('PRAGMA journal_mode = WAL;');
    migrate(db);
  } catch (error) {
    db.close();
    throw error;
  }
  return createStore(db);
}

/**
 * @param {DatabaseSync} db
 */
function migrate(db) {
  const current = /** @type {number} */ (db.prepare('PRAGMA user_version').get().user_version);
  if (!Number.isSafeInteger(current) || current < 0) throw new ConfigError('database has an unreadable schema version');
  if (current > SCHEMA_VERSION) {
    throw new ConfigError(`database schema ${current} is newer than this program (${SCHEMA_VERSION})`);
  }
  for (const migration of MIGRATIONS) {
    if (migration.version <= current) continue;
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(migration.sql);
      // The version is a number from MIGRATIONS, never from input.
      db.exec(`PRAGMA user_version = ${migration.version}`);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw new ConfigError(`database migration to version ${migration.version} failed`, { cause: error });
    }
  }
}

/**
 * @param {DatabaseSync} db
 * @returns {Store}
 */
function createStore(db) {
  const findPost = db.prepare('SELECT 1 AS found FROM posts WHERE source = ? AND id = ?');
  const insertPost = db.prepare(`
    INSERT INTO posts (source, id, url, author, text, created_at, lang, likes, reposts, replies, links, tags)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const insertTag = db.prepare('INSERT OR IGNORE INTO post_tags (source, id, tag) VALUES (?, ?, ?)');
  const refreshCounts = db.prepare(
    'UPDATE posts SET likes = ?, reposts = ?, replies = ? WHERE source = ? AND id = ?',
  );
  const selectPost = db.prepare(`SELECT ${POST_COLUMNS} FROM posts p WHERE p.source = ? AND p.id = ?`);
  const deleteOlder = db.prepare('DELETE FROM posts WHERE created_at < ?');
  const deleteAuthor = db.prepare('DELETE FROM posts WHERE lower(author) = lower(?)');
  const deleteAuthorIn = db.prepare('DELETE FROM posts WHERE lower(author) = lower(?) AND source = ?');
  let closed = false;

  /** @param {unknown} value @param {string} name */
  const sourceArg = (value, name) => {
    if (!SOURCES.includes(/** @type {any} */ (value))) fail(`${name} unknown`);
    return /** @type {SourceName} */ (value);
  };

  /** @param {string} name */
  const openCheck = (name) => {
    if (closed) throw new CollectorError('closed', `store is closed (${name})`);
  };

  /** @type {Store} */
  const store = {
    upsertPosts(posts) {
      openCheck('upsertPosts');
      if (!Array.isArray(posts)) throw new ValidationError(['posts must be an array']);
      // Check every post before the first write: a bad one stores nothing.
      const valid = posts.map((post, index) => {
        try {
          return validatePost(post);
        } catch (error) {
          const problems = error instanceof ValidationError ? error.problems : [String(error)];
          throw new ValidationError(problems.map((p) => `post ${index}: ${p}`));
        }
      });
      let inserted = 0;
      let updated = 0;
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const post of valid) {
          if (findPost.get(post.source, post.id)) {
            // A repeat refreshes the counts only; the first stored text, links and tags stay.
            refreshCounts.run(post.counts.likes, post.counts.reposts, post.counts.replies, post.source, post.id);
            updated += 1;
          } else {
            insertPost.run(
              post.source, post.id, post.url, post.author, post.text, post.createdAt, post.lang,
              post.counts.likes, post.counts.reposts, post.counts.replies,
              JSON.stringify(post.links), JSON.stringify(post.tags),
            );
            for (const tag of post.tags) insertTag.run(post.source, post.id, tag);
            inserted += 1;
          }
        }
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
      return { inserted, updated };
    },

    search(query) {
      openCheck('search');
      const f = normaliseSearch(query);
      const { where, params } = buildWhere(f);
      const total = Number(db.prepare(`SELECT COUNT(*) AS n FROM posts p ${where}`).get(...params).n);
      const rows = db.prepare(
        `SELECT ${POST_COLUMNS} FROM posts p ${where} ORDER BY ${orderBy(f.sort)} LIMIT ? OFFSET ?`,
      ).all(...params, f.limit, f.offset);
      return { items: rows.map(rowToPost), total };
    },

    iterate(query) {
      openCheck('iterate');
      const f = normaliseSearch(query);
      const { where, params } = buildWhere(f);
      // Same filters and order as search, no paging. The statement is prepared now,
      // rows are read as the caller pulls them.
      const statement = db.prepare(`SELECT ${POST_COLUMNS} FROM posts p ${where} ORDER BY ${orderBy(f.sort)}`);
      return (function* rows() {
        for (const row of statement.iterate(...params)) yield rowToPost(row);
      })();
    },

    get(source, id) {
      openCheck('get');
      sourceArg(source, 'source');
      if (typeof id !== 'string' || id === '') fail('id must be a non-empty string');
      const row = selectPost.get(source, id);
      return row ? rowToPost(row) : null;
    },

    deleteOlderThan(cutoffIso) {
      openCheck('deleteOlderThan');
      const cutoff = isoTime(cutoffIso, 'cutoff');
      // Compares the stored createdAt, not the time of collection. Tags go with the posts (ON DELETE CASCADE).
      return Number(deleteOlder.run(cutoff).changes);
    },

    deleteByAuthor(author, source) {
      openCheck('deleteByAuthor');
      const name = nonEmptyText(author, 'author', MAX_TEXT_ARG);
      if (source === undefined) return Number(deleteAuthor.run(name).changes);
      return Number(deleteAuthorIn.run(name, sourceArg(source, 'source')).changes);
    },

    stats() {
      openCheck('stats');
      const totals = db.prepare(
        'SELECT COUNT(*) AS total, MIN(created_at) AS oldest, MAX(created_at) AS newest FROM posts',
      ).get();
      /** @type {Record<string, number>} */
      const bySource = {};
      for (const name of SOURCES) bySource[name] = 0;
      for (const row of db.prepare('SELECT source, COUNT(*) AS n FROM posts GROUP BY source').all()) {
        bySource[String(row.source)] = Number(row.n);
      }
      const authors = db.prepare(
        "SELECT COUNT(DISTINCT lower(author)) AS n FROM posts WHERE author <> ''",
      ).get();
      return {
        total: Number(totals.total),
        bySource,
        oldest: totals.oldest === null ? null : String(totals.oldest),
        newest: totals.newest === null ? null : String(totals.newest),
        authors: Number(authors.n),
      };
    },

    close() {
      if (closed) return;
      closed = true;
      db.close();
    },
  };
  return store;
}
