// Export of posts as JSON Lines or CSV. Owned by the CLI (docs/contracts.md section 9).
// Text from the networks is untrusted: a CSV cell that a spreadsheet would run as a
// formula gets a leading apostrophe, and every cell is quoted.

import { once } from 'node:events';
import { ConfigError } from '../contracts.js';

/** @typedef {import('../contracts.js').Post} Post */

export const FORMATS = Object.freeze(['jsonl', 'csv']);
export const CSV_COLUMNS = Object.freeze([
  'source', 'id', 'url', 'author', 'text', 'createdAt', 'lang', 'likes', 'reposts', 'replies', 'links', 'tags',
]);

/**
 * A cell that starts (after optional spaces) with = + - @ TAB or CR is read as a formula
 * by spreadsheets. Such a cell gets a leading apostrophe.
 */
const FORMULA_START = /^[ \t]*[=+\-@\t\r]/;

/**
 * One CSV cell, quoted, with formula protection.
 * @param {unknown} value
 * @returns {string}
 */
export function csvCell(value) {
  let text = value === null || value === undefined ? '' : String(value);
  if (FORMULA_START.test(text)) text = `'${text}`;
  return `"${text.replaceAll('"', '""')}"`;
}

/** @param {Post} post @returns {string} one CSV record, CRLF terminated (RFC 4180) */
export function csvRecord(post) {
  const values = [
    post.source, post.id, post.url, post.author, post.text, post.createdAt, post.lang ?? '',
    post.counts.likes, post.counts.reposts, post.counts.replies,
    post.links.join(' '), post.tags.join(' '),
  ];
  return `${values.map(csvCell).join(',')}\r\n`;
}

/** The header record of the CSV file. */
export const CSV_HEADER = `${CSV_COLUMNS.map(csvCell).join(',')}\r\n`;

/** @param {Post} post @returns {string} one JSON Lines record */
export function jsonLine(post) {
  return `${JSON.stringify(post)}\n`;
}

/**
 * Writes all posts to a writable stream, waiting for `drain` when the stream is full.
 * @param {object} options
 * @param {Iterable<Post>} options.posts
 * @param {'jsonl' | 'csv'} options.format
 * @param {{write(chunk: string): boolean}} options.out  e.g. a fs write stream or process.stdout
 * @returns {Promise<number>} number of posts written
 */
export async function exportPosts({ posts, format, out }) {
  if (!FORMATS.includes(format)) throw new ConfigError(`format must be one of ${FORMATS.join(', ')}`);
  const emitter = /** @type {import('node:events').EventEmitter} */ (/** @type {any} */ (out));
  /** @param {string} chunk */
  const write = async (chunk) => {
    if (!out.write(chunk)) await once(emitter, 'drain');
  };
  let count = 0;
  if (format === 'csv') await write(CSV_HEADER);
  for (const post of posts) {
    await write(format === 'csv' ? csvRecord(post) : jsonLine(post));
    count += 1;
  }
  return count;
}
