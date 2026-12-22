import { matchingLines } from './log.mjs';
import { addressedTo, cut, receivedMessages, shortId } from './message.mjs';

const DAY_MS = 24 * 3_600_000;
const HOOK_QUESTIONS = 5;
const HOOK_TEXT_LENGTH = 600;

// A conversation log keeps every message after the client compacts the conversation. It also has
// the output of each reply this session sent, so nothing else has to record what is still open.
export function openQuestions(log, session) {
  const own = shortId(session);
  const lines = matchingLines(log, [addressedTo(session), `${own}-`]);
  const reply = new RegExp(`(?:Reply|Question) ${own}-\\w{6} to (\\w{8}-\\w{6})`, 'g');
  const answered = new Set(lines.flatMap((line) => [...line.matchAll(reply)].map(([, id]) => id)));
  return [...receivedMessages(lines, session).values()].filter(({ kind, id, audience, at }) => (
    // One of several recipients usually answers a broadcast, so that question goes stale sooner.
    kind === 'Question' && !answered.has(id) && Date.now() - at < (audience ? 1 : 7) * DAY_MS
  ));
}

function age(at) {
  const minutes = Math.max(1, Math.round((Date.now() - at) / 60_000));
  const [number, unit] = minutes < 60 ? [minutes, 'minute'] : minutes < 2_880 ? [Math.round(minutes / 60), 'hour'] : [Math.round(minutes / 1_440), 'day'];
  return `${number} ${unit}${number === 1 ? '' : 's'} ago`;
}

// The hook passes the command that lists the rest, because it shows only the newest questions.
export function questionList(questions, { hook } = {}) {
  if (!questions.length) return hook ? '' : 'No open questions for this session.';
  const shown = hook ? questions.slice(-HOOK_QUESTIONS) : questions;
  const hidden = questions.length - shown.length;
  return [
    'Questions from other sessions that this session has not answered:',
    ...shown.map(({ id, from, at, text, guidance }) => `Question ${id} from ${from}, ${age(at)}:\n${hook ? cut(text, HOOK_TEXT_LENGTH) : text}\n${guidance}`),
    ...(hidden ? [`${hidden} older ${hidden === 1 ? 'question is' : 'questions are'} not shown. Run ${hook} inbox to see them all.`] : []),
  ].join('\n\n');
}
