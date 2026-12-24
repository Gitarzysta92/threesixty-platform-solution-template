// Front end of the collector page. Every node is built with createElement and
// textContent; never innerHTML. Text from the networks is untrusted and is only
// ever shown as text. Links are shown only for http and https.
'use strict';

const PAGE_SIZE = 20;
const SOURCE_NAMES = new Map([
  ['bluesky', 'Bluesky'],
  ['mastodon', 'Mastodon'],
  ['hackernews', 'Hacker News'],
  ['feed', 'Feed'],
]);

const form = /** @type {HTMLFormElement} */ (document.getElementById('filters'));
const statsLine = /** @type {HTMLElement} */ (document.getElementById('stats'));
const statusLine = /** @type {HTMLElement} */ (document.getElementById('status'));
const results = /** @type {HTMLOListElement} */ (document.getElementById('results'));
const prev = /** @type {HTMLButtonElement} */ (document.getElementById('prev'));
const next = /** @type {HTMLButtonElement} */ (document.getElementById('next'));
const pageInfo = /** @type {HTMLElement} */ (document.getElementById('pageinfo'));

let offset = 0;
let total = 0;
let requestNo = 0;

/** @param {unknown} value @returns {string | null} the URL if it is http or https */
function safeHref(value) {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : null;
  } catch {
    return null;
  }
}

/**
 * @param {string} tag
 * @param {Record<string, string>} [attrs]
 * @param {string} [text]
 */
function el(tag, attrs = {}, text) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(attrs)) node.setAttribute(name, value);
  if (text !== undefined) node.textContent = text;
  return node;
}

/** @param {HTMLElement} list @param {Node} child */
function addItem(list, child) {
  list.append(el('li'));
  list.lastElementChild?.append(child);
}

/** @param {string} tag */
function searchTag(tag) {
  const field = /** @type {HTMLInputElement} */ (form.elements.namedItem('tag'));
  field.value = tag;
  offset = 0;
  load();
}

/** @param {Record<string, any>} item */
function renderPost(item) {
  const li = el('li', { class: 'post' });

  const meta = el('div', { class: 'meta' });
  const sourceName = typeof item.source === 'string' ? SOURCE_NAMES.get(item.source) ?? 'Unknown' : 'Unknown';
  meta.append(el('span', {}, sourceName));
  if (typeof item.author === 'string' && item.author !== '') meta.append(el('span', {}, item.author));
  if (typeof item.lang === 'string') meta.append(el('span', {}, item.lang));
  const created = typeof item.createdAt === 'string' ? new Date(item.createdAt) : null;
  const valid = created !== null && !Number.isNaN(created.getTime());
  meta.append(el('time', { datetime: valid ? created.toISOString() : '' }, valid ? created.toLocaleString() : ''));
  li.append(meta);

  li.append(el('p', { class: 'text' }, typeof item.text === 'string' ? item.text : ''));

  const counts = item.counts ?? {};
  const countList = el('ul', { class: 'counts' });
  addItem(countList, el('span', {}, `likes ${Number(counts.likes) || 0}`));
  addItem(countList, el('span', {}, `reposts ${Number(counts.reposts) || 0}`));
  addItem(countList, el('span', {}, `replies ${Number(counts.replies) || 0}`));
  li.append(countList);

  if (Array.isArray(item.tags) && item.tags.length > 0) {
    const tagList = el('ul', { class: 'tags' });
    for (const tag of item.tags) {
      if (typeof tag !== 'string') continue;
      const button = el('button', { type: 'button' }, `#${tag}`);
      button.addEventListener('click', () => searchTag(tag));
      addItem(tagList, button);
    }
    li.append(tagList);
  }

  const linkList = el('ul', { class: 'links' });
  const postHref = safeHref(item.url);
  if (postHref !== null) {
    addItem(linkList, el('a', { href: postHref, rel: 'noopener noreferrer', target: '_blank' }, 'Open post'));
  }
  if (Array.isArray(item.links)) {
    for (const link of item.links) {
      const href = safeHref(link);
      if (href !== null) addItem(linkList, el('a', { href, rel: 'noopener noreferrer', target: '_blank' }, href));
    }
  }
  if (linkList.childElementCount > 0) li.append(linkList);
  return li;
}

/** @param {FormData} data @returns {URLSearchParams} the filters; empty fields are left out */
function queryFromForm(data) {
  const params = new URLSearchParams();
  for (const name of ['q', 'source', 'author', 'tag', 'lang', 'sort']) {
    const value = String(data.get(name) ?? '').trim();
    if (value !== '') params.set(name, value);
  }
  const since = String(data.get('since') ?? '');
  if (since !== '') params.set('since', `${since}T00:00:00.000Z`);
  // The "to" date is included; the API's until is exclusive, so use the next day.
  const until = String(data.get('until') ?? '');
  if (until !== '') {
    const day = new Date(`${until}T00:00:00.000Z`);
    if (!Number.isNaN(day.getTime())) {
      day.setUTCDate(day.getUTCDate() + 1);
      params.set('until', day.toISOString());
    }
  }
  params.set('limit', String(PAGE_SIZE));
  params.set('offset', String(offset));
  return params;
}

async function load() {
  const current = ++requestNo;
  const params = queryFromForm(new FormData(form));
  statusLine.textContent = 'Loading…';
  prev.disabled = true;
  next.disabled = true;
  try {
    const response = await fetch(`/api/posts?${params}`, {
      headers: { Accept: 'application/json' },
      cache: 'no-store',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
    });
    const body = await response.json().catch(() => ({}));
    if (current !== requestNo) return;
    if (!response.ok) {
      const reason = typeof body.parameter === 'string' ? ` (check ${body.parameter})` : '';
      statusLine.textContent = `The search failed with ${response.status}${reason}.`;
      results.replaceChildren();
      pageInfo.textContent = '';
      return;
    }
    total = Number(body.total) || 0;
    const items = Array.isArray(body.items) ? body.items.filter((item) => item !== null && typeof item === 'object') : [];
    results.replaceChildren(...items.map(renderPost));
    statusLine.textContent = total === 0 ? 'No posts match.' : '';
    pageInfo.textContent = total === 0 ? '' : `${offset + 1}–${offset + items.length} of ${total}`;
    prev.disabled = offset === 0;
    next.disabled = offset + PAGE_SIZE >= total;
  } catch {
    if (current !== requestNo) return;
    statusLine.textContent = 'Could not reach the collector. Try again.';
  }
}

async function loadStats() {
  try {
    const response = await fetch('/api/stats', { cache: 'no-store', credentials: 'omit' });
    if (!response.ok) return;
    const stats = await response.json();
    const parts = Object.entries(stats.bySource ?? {}).map(([name, count]) => {
      return `${SOURCE_NAMES.get(name) ?? 'Unknown'} ${Number(count) || 0}`;
    });
    statsLine.textContent = `${Number(stats.total) || 0} posts${parts.length ? ` (${parts.join(', ')})` : ''}`;
  } catch {
    statsLine.textContent = '';
  }
}

form.addEventListener('submit', (event) => {
  event.preventDefault();
  offset = 0;
  load();
});
prev.addEventListener('click', () => {
  offset = Math.max(0, offset - PAGE_SIZE);
  load();
});
next.addEventListener('click', () => {
  offset += PAGE_SIZE;
  load();
});

loadStats();
load();
