// Conversation logs, feedback, "Talk to OMAG" messages and rate limits.
//
//   pk CONV#<conversationId>  sk TURN#<iso>#<rand>   gsi1pk TURNS#<yyyy-mm-dd>  gsi1sk <turnId>
//   pk CONTACT#<yyyy-mm-dd>   sk <iso>#<rand>        gsi1pk CONTACTS            gsi1sk <iso>
//   pk RATE#<scope>#<date>    sk -                   (counters; expire after 2 days)
//   pk ASKED#<conversation>   sk -                   (the question Ranger is waiting on; 2 days)

import { createHash, randomBytes } from 'node:crypto';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { kv } from './storage.mjs';
import { metric } from './metrics.mjs';
import { notify } from './notify.mjs';

const TABLE = () => process.env.TABLE_NAME;
import { getConfig } from './config.mjs';
/** Days to keep records (Settings → Privacy notice), read when each record is written. */
const RETENTION_DAYS = async () => Number((await getConfig()).settings.retentionDays || process.env.RETENTION_DAYS || 548);
const SALT = () => process.env.HASH_SALT || 'local-dev';
let ddb;
const db = () => (ddb ||= DynamoDBDocumentClient.from(new DynamoDBClient({}), { marshallOptions: { removeUndefinedValues: true } }));

export const hash = (v) => createHash('sha256').update(SALT() + '|' + String(v || '')).digest('hex').slice(0, 24);
export const day = (d = new Date()) => d.toISOString().slice(0, 10);
const epoch = (days) => Math.floor(Date.now() / 1000) + days * 86400;

/* ---------- daily AI spending limit ---------- */
// What Ranger has spent on the AI model today (estimated from token counts), so a flood of expensive
// requests can't run up the bill: once today's estimate reaches the limit in Settings, new member
// questions are turned away until midnight UTC. Prices: Settings if set, else GPT-5.6 Terra's.
export const DEFAULT_RATES = { in: 2.2, out: 13.2 };   // US dollars per million tokens
/** Estimated dollars for one answer. Cached input is billed at about a tenth of the normal rate. */
export function turnCost(usage = {}, prices = {}) {
  const rin = prices.in || DEFAULT_RATES.in, rout = prices.out || DEFAULT_RATES.out;
  const input = Math.max(0, (usage.inputTokens || 0) - (usage.cacheReadInputTokens || 0) * 0.9);
  return (input / 1e6) * rin + ((usage.outputTokens || 0) / 1e6) * rout;
}
const SPEND_KEY = () => `RATE#spend#${day()}`;
export async function addSpend(dollars) {
  const micro = Math.round(Math.max(0, dollars) * 1e6);
  if (!micro) return;
  if (!TABLE()) { const r = await kv.get(SPEND_KEY(), '-'); await kv.put({ pk: SPEND_KEY(), sk: '-', micro: (r?.micro || 0) + micro, expiresAt: epoch(2) }); return; }
  await db().send(new UpdateCommand({
    TableName: TABLE(), Key: { pk: SPEND_KEY(), sk: '-' },
    UpdateExpression: 'ADD micro :m SET expiresAt = if_not_exists(expiresAt, :exp)',
    ExpressionAttributeValues: { ':m': micro, ':exp': epoch(2) }
  }));
}
/** Dollars spent today (estimate). */
export async function spentToday() {
  const r = await kv.get(SPEND_KEY(), '-');
  return (r?.micro || 0) / 1e6;
}

/** One more use of a daily counter, refused once it reaches the limit. */
async function bumpCounter(pk, limit) {
  try {
    await db().send(new UpdateCommand({
      TableName: TABLE(), Key: { pk, sk: '-' },
      UpdateExpression: 'ADD n :one SET expiresAt = if_not_exists(expiresAt, :exp)',
      ConditionExpression: 'attribute_not_exists(n) OR n < :lim',
      ExpressionAttributeValues: { ':one': 1, ':lim': limit, ':exp': epoch(2) }
    }));
    return true;
  } catch (e) {
    if (e.name === 'ConditionalCheckFailedException') return false;
    throw e;
  }
}
/** "Talk to OMAG" emails staff, so it's limited: 5 per person and 60 in all per day. */
export async function checkContactLimit(ip) {
  if (!TABLE()) return { ok: true };
  if (!(await bumpCounter(`RATE#contact#${day()}`, 60))) return { ok: false, reason: 'Ranger can’t send more messages today. Please call OMAG directly.' };
  if (!(await bumpCounter(`RATE#contact#ip#${hash(ip)}#${day()}`, 5))) return { ok: false, reason: 'You’ve sent today’s limit of messages. Please call OMAG directly.' };
  return { ok: true };
}
/** Thumbs up/down: generous, just enough to stop a script from hammering it. */
export async function checkFeedbackLimit(ip) {
  if (!TABLE()) return { ok: true };
  return (await bumpCounter(`RATE#feedback#ip#${hash(ip)}#${day()}`, 300)) ? { ok: true } : { ok: false, reason: 'Too many ratings today.' };
}

/** Answers to Ranger's own questions per person per day. High, because an interview can run long; it only stops abuse. */
export const DAILY_ANSWER_LIMIT = 200;
const questionKey = (q) => hash(`${q?.question || ''}|${(q?.options || []).join('|')}`);

/** Ranger asked a question in this conversation: the member's next message answers it. */
export async function rememberQuestion(conversationId, q) {
  await kv.put({ pk: `ASKED#${conversationId}`, sk: '-', q: questionKey(q), expiresAt: epoch(2) });
}

/**
 * True if this message answers the question Ranger is waiting on in this conversation (the question
 * the browser sent back matches the one the server recorded). Used once: the record is removed.
 */
export async function takeAnswer(conversationId, q) {
  if (!q?.question) return false;
  const rec = await kv.get(`ASKED#${conversationId}`, '-');
  if (!rec || rec.q !== questionKey(q) || (rec.expiresAt && rec.expiresAt < Date.now() / 1000)) return false;
  await kv.del(`ASKED#${conversationId}`, '-');
  return true;
}

/**
 * Daily limits. An answer to one of Ranger's questions (answer: true) doesn't use up the member's
 * daily questions; it counts toward a separate, higher allowance and still toward the global cap.
 */
export async function checkRateLimit(ip, { perIp = 60, global = 600, answer = false } = {}) {
  if (!TABLE()) return { ok: true };
  const bump = async (pk, limit) => {
    try {
      await db().send(new UpdateCommand({
        TableName: TABLE(),
        Key: { pk, sk: '-' },
        UpdateExpression: 'ADD n :one SET expiresAt = if_not_exists(expiresAt, :exp)',
        ConditionExpression: 'attribute_not_exists(n) OR n < :lim',
        ExpressionAttributeValues: { ':one': 1, ':lim': limit, ':exp': epoch(2) }
      }));
      return true;
    } catch (e) {
      if (e.name === 'ConditionalCheckFailedException') return false;
      throw e;
    }
  };
  if (!(await bump(`RATE#global#${day()}`, global))) { metric('GlobalLimitReached'); return { ok: false, reason: 'Ranger has reached its daily limit. Please try again tomorrow, or contact OMAG directly.' }; }
  if (answer) {
    if (!(await bump(`RATE#ans#${hash(ip)}#${day()}`, DAILY_ANSWER_LIMIT))) { metric('PersonLimitReached'); return { ok: false, reason: "You've reached today's limit. Please try again tomorrow, or contact OMAG directly." }; }
    return { ok: true };
  }
  if (!(await bump(`RATE#ip#${hash(ip)}#${day()}`, perIp))) { metric('PersonLimitReached'); return { ok: false, reason: "You've reached today's question limit. Please try again tomorrow, or contact OMAG directly." }; }
  return { ok: true };
}

/** Documents built per day: 30 per person, 300 for everyone (each one is cheap; this only stops abuse). */
export async function checkDocLimit(ip) {
  if (!TABLE()) return { ok: true };
  const bump = async (pk, limit) => {
    try {
      await db().send(new UpdateCommand({
        TableName: TABLE(), Key: { pk, sk: '-' },
        UpdateExpression: 'ADD n :one SET expiresAt = if_not_exists(expiresAt, :exp)',
        ConditionExpression: 'attribute_not_exists(n) OR n < :lim',
        ExpressionAttributeValues: { ':one': 1, ':lim': limit, ':exp': epoch(2) }
      }));
      return true;
    } catch (e) { if (e.name === 'ConditionalCheckFailedException') return false; throw e; }
  };
  if (!(await bump(`RATE#docs#${day()}`, 300))) return { ok: false, reason: 'Ranger has built its limit of documents for today. Please try again tomorrow.' };
  if (!(await bump(`RATE#docs#ip#${hash(ip)}#${day()}`, 30))) return { ok: false, reason: "You've built today's limit of documents. Please try again tomorrow." };
  return { ok: true };
}

/** Files members attach: 40 a day per person, 500 a day in all. */
export async function checkAttachLimit(ip) {
  if (!TABLE()) return { ok: true };
  const bump = async (pk, limit) => {
    try {
      await db().send(new UpdateCommand({
        TableName: TABLE(), Key: { pk, sk: '-' },
        UpdateExpression: 'ADD n :one SET expiresAt = if_not_exists(expiresAt, :exp)',
        ConditionExpression: 'attribute_not_exists(n) OR n < :lim',
        ExpressionAttributeValues: { ':one': 1, ':lim': limit, ':exp': epoch(2) }
      }));
      return true;
    } catch (e) { if (e.name === 'ConditionalCheckFailedException') return false; throw e; }
  };
  if (!(await bump(`RATE#attach#${day()}`, 500))) return { ok: false, reason: 'Ranger has read its limit of attached files for today. Please try again tomorrow.' };
  if (!(await bump(`RATE#attach#ip#${hash(ip)}#${day()}`, 40))) return { ok: false, reason: "You've attached today's limit of files. Please try again tomorrow." };
  return { ok: true };
}

/** One row per document built (no answers are stored, only which document, for whom and when). */
export async function logDocument({ kind, title, form, city, browserId, ip, blanks, conversationId }) {
  const at = new Date().toISOString();
  await kv.put({
    pk: `DOCFILL#${day()}`, sk: `${at}#${randomBytes(3).toString('hex')}`,
    gsi1pk: `DOCFILLS#${day()}`, gsi1sk: at,
    type: 'docfill', at, kind, title, form: form || undefined, city: city ? String(city).slice(0, 120) : undefined,
    browser: hash(browserId), ip: hash(ip), blanks: blanks || 0, conversationId: conversationId || undefined,
    expiresAt: epoch(await RETENTION_DAYS())
  });
}

/** Documents built in the last `days` days (UTC). */
export async function listDocumentFills({ days = 30 } = {}) {
  const out = [];
  const n = Math.min(Math.max(1, days), 366);
  for (let i = 0; i < n; i += 10) {
    const batch = [];
    for (let j = i; j < Math.min(i + 10, n); j++) batch.push(day(new Date(Date.now() - j * 86400000)));
    for (const r of await Promise.all(batch.map((d) => kv.queryIndex(`DOCFILLS#${d}`, { limit: 5000 })))) out.push(...r);
  }
  return out.map(({ pk, sk, gsi1pk, gsi1sk, ip, expiresAt, ...x }) => x);
}

export function newTurnId() {
  return `TURN#${new Date().toISOString()}#${randomBytes(3).toString('hex')}`;
}

export async function logTurn({ conversationId, turnId, browserId, ip, city, form, question, attachments, answer, citations, unread, usage, toolCalls, latencyMs, model, error, preview }) {
  await kv.put({
    pk: `CONV#${conversationId}`,
    sk: turnId,
    gsi1pk: preview ? `PREVIEW#${day()}` : `TURNS#${day()}`,
    gsi1sk: turnId,
    type: 'turn',
    day: day(),
    browser: hash(browserId),
    ip: hash(ip),
    city: city || undefined,
    form: form || undefined,
    question: String(question || '').slice(0, 4000),
    attachments: attachments?.length ? attachments.slice(0, 3) : undefined,   // file names only, never their text
    answer: String(answer || '').slice(0, 12000),
    citations: citations?.map((c) => c.id),
    unreadCitations: unread?.length ? unread : undefined,
    tools: toolCalls?.length,
    inputTokens: usage?.inputTokens,
    outputTokens: usage?.outputTokens,
    cacheReadTokens: usage?.cacheReadInputTokens,
    latencyMs,
    model,
    error: error || undefined,
    expiresAt: epoch(await RETENTION_DAYS())
  });
}

export async function saveFeedback({ conversationId, turnId, rating, note }) {
  return kv.patch(`CONV#${conversationId}`, turnId, { rating, ratingNote: note ? String(note).slice(0, 1000) : null, ratedAt: new Date().toISOString() });
}

export async function saveContact({ conversationId, name, phone, city, form, note, transcript, ip }) {
  // Saved first, so the note is never lost if the email can't be sent.
  await storeContact({ conversationId, name, phone, city, form, note, transcript, ip });
  // Emailed to Settings → "Talk to OMAG" messages (or the alerts list until someone confirms there).
  // Email subjects can't hold line breaks or control characters, so those are flattened.
  const oneLine = (v, n) => String(v || '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
  await notify(
    `Ranger: ${oneLine(name, 60) || 'a member'}${city ? ` (${oneLine(city, 50)})` : ''} asked to talk to OMAG`,
    [
      'A member used "Talk to OMAG" in Ranger. Please call them back.',
      '',
      `Name: ${name || 'not given'}`,
      `Phone: ${phone || 'not given'}`,
      `Municipality: ${city || 'not given'}`,
      `Program type: ${form || 'not given'}`,
      `Conversation: ${conversationId || 'n/a'}`,
      '',
      'Their note:',
      String(note || '(none)').slice(0, 2000),
      '',
      process.env.ADMIN_URL ? `See it in the admin panel: ${process.env.ADMIN_URL}#messages\n` : '',
      '--- Conversation ---',
      String(transcript || '').slice(0, 20000)
    ].join('\n'),
    'messages'
  );
}
async function storeContact({ conversationId, name, phone, city, form, note, transcript, ip }) {
  const now = new Date().toISOString();
  await kv.put({
    pk: `CONTACT#${day()}`,
    sk: `${now}#${randomBytes(3).toString('hex')}`,
    gsi1pk: 'CONTACTS', gsi1sk: now,
    type: 'contact',
    conversationId, name, phone, city, form,
    note: String(note || '').slice(0, 2000),
    transcript: String(transcript || '').slice(0, 20000),
    ip: hash(ip),
    expiresAt: epoch(await RETENTION_DAYS())
  });
}

/* ---------- for the admin panel ---------- */
const turnSummary = (t) => ({
  conversationId: t.pk.slice(5), turnId: t.sk, at: t.sk.split('#')[1], day: t.day,
  city: t.city, form: t.form, question: t.question, attachments: t.attachments || [], answer: t.answer,
  citations: t.citations || [], unread: t.unreadCitations || [], rating: t.rating, ratingNote: t.ratingNote,
  inputTokens: t.inputTokens, outputTokens: t.outputTokens, cacheReadTokens: t.cacheReadTokens, latencyMs: t.latencyMs, model: t.model, error: t.error,
  browser: t.browser
});

/** Member questions from the last `days` days (UTC), newest day first. Queries days 10 at a time. */
export async function listTurns({ days = 14, limit = 300 } = {}) {
  const out = [];
  const n = Math.min(Math.max(1, days), 366);
  for (let i = 0; i < n && out.length < limit; i += 10) {
    const batch = [];
    for (let j = i; j < Math.min(i + 10, n); j++) batch.push(day(new Date(Date.now() - j * 86400000)));
    const results = await Promise.all(batch.map((d) => kv.queryIndex(`TURNS#${d}`, { limit })));
    for (const r of results) out.push(...r);
  }
  return out.slice(0, limit).map(turnSummary);
}

export async function getConversation(conversationId) {
  const items = await kv.query(`CONV#${conversationId}`, { newestFirst: false, limit: 100 });
  return items.map(turnSummary);
}

export async function listContacts({ limit = 100 } = {}) {
  const items = await kv.queryIndex('CONTACTS', { limit });
  return items.map((c) => ({ at: c.gsi1sk, conversationId: c.conversationId, name: c.name, phone: c.phone, city: c.city, form: c.form, note: c.note, transcript: c.transcript }));
}

/** Rough usage numbers for the dashboard. */
export async function usageStats({ days = 30 } = {}) {
  const turns = await listTurns({ days, limit: 5000 });
  const byDay = {};
  for (let i = days - 1; i >= 0; i--) byDay[day(new Date(Date.now() - i * 86400000))] = 0;
  let up = 0, down = 0, errors = 0, inTok = 0, outTok = 0;
  const forms = {}, convs = new Set();
  for (const t of turns) {
    if (t.day in byDay) byDay[t.day]++;
    if (t.rating === 'up') up++;
    if (t.rating === 'down') down++;
    if (t.error) errors++;
    inTok += t.inputTokens || 0; outTok += t.outputTokens || 0;
    if (t.form) forms[t.form] = (forms[t.form] || 0) + 1;
    convs.add(t.conversationId);
  }
  return { days, questions: turns.length, conversations: convs.size, up, down, errors, inputTokens: inTok, outputTokens: outTok, byDay, forms };
}
