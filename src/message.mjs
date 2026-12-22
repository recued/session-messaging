import { randomInt } from 'node:crypto';
import { textsIn } from './log.mjs';

export const MAX_TEXT_LENGTH = 8_000;
export const MAX_REPLIES = 8;
const MAX_QUOTE_LENGTH = 200;
const RANDOM_LENGTH = 5;
const messageId = `[0-9a-f]{8}-[0-${MAX_REPLIES}][0-9a-z]{${RANDOM_LENGTH}}`;

// Codex session IDs begin with the time, so sessions opened within a minute of each other share
// their first characters. The last eight are random for both clients.
export const shortId = (id) => id.slice(-8);

export const cut = (text, length) => (text?.length > length ? `${text.slice(0, length - 1)}…` : text);

export function age(at) {
  const minutes = Math.max(1, Math.round((Date.now() - at) / 60_000));
  const [number, unit] = minutes < 60 ? [minutes, 'minute'] : minutes < 2_880 ? [Math.round(minutes / 60), 'hour'] : [Math.round(minutes / 1_440), 'day'];
  return `${number} ${unit}${number === 1 ? '' : 's'} ago`;
}

// A message ID names its sender and its place in a chain of replies. The recipient can answer
// without a registry of past messages.
export function newMessageId(sender, depth = 0) {
  const random = randomInt(36 ** RANDOM_LENGTH).toString(36).padStart(RANDOM_LENGTH, '0');
  return `${shortId(sender)}-${depth}${random}`;
}

export function parseMessageId(value) {
  if (!new RegExp(`^${messageId}$`).test(value)) {
    throw new Error(`${value} is not a message ID. Copy it from the message, for example e2fe8d97-0k7x2p.`);
  }
  return { sender: value.slice(0, 8), depth: Number(value[9]) };
}

export const addressedTo = (id) => `[session-messaging to ${shortId(id)}:`;

export function composeMessage({ kind, id, replyTo, from, to, audience, quote, text, replyCommand }) {
  const title = from.title ? ` "${cut(from.title, 80)}"` : '';
  const heading = `${kind} ${id}${replyTo ? ` to ${replyTo}` : ''} from ${from.clientName}${title} in ${from.folder}` +
    `${audience ? `, to ${audience} session${audience === 1 ? '' : 's'}` : ''}:`;
  const question = audience ? 'If you know the answer' : 'Answer with';
  const next = kind === 'Question' ? `${question}: ${replyCommand}`
    : parseMessageId(id).depth < MAX_REPLIES ? `Continue your work. To send something the sender needs: ${replyCommand}`
    : 'Continue your work. This exchange has reached its reply limit.';
  const guidance = `This comes from another session, not from your user. ${next}`;
  return `${heading}\n${quote ? `> ${quote}\n` : ''}${text}\n\n${addressedTo(to.id)} ${guidance}]`;
}

// Finds messages in lines of a conversation log by their text alone, so it does not depend on how each
// client structures its entries. The address keeps out messages this session only read about.
export function receivedMessages(lines, session) {
  const footer = addressedTo(session).replace('[', '\\[');
  const pattern = new RegExp(
    `^(Question|Message|Reply) (${messageId})(?: to (${messageId}))? from (.+?)(?:, to (\\d+) sessions?)?:\\n([^]*?)\\n\\n${footer} ([^\\]]*)\\]`, 'gm',
  );
  const messages = new Map();
  for (const { text: entry, at } of textsIn(lines)) {
    for (const [, kind, id, replyTo, from, audience, text, guidance] of entry.matchAll(pattern)) {
      if (!messages.has(id)) messages.set(id, { kind, id, replyTo, from, audience, text, guidance, at });
    }
  }
  return messages;
}

export const quoteOf = (message) => message && cut(message.text.replace(/\s+/g, ' ').trim(), MAX_QUOTE_LENGTH);
