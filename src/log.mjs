import { closeSync, fstatSync, openSync, readSync } from 'node:fs';

const CHUNK_BYTES = 8 << 20;
const BLOCK_BYTES = 64 << 10;
const NEWLINE = 10;

function lineStart(fd, position) {
  const block = Buffer.allocUnsafe(BLOCK_BYTES);
  for (let end = position; end > 0; end -= BLOCK_BYTES) {
    const start = Math.max(0, end - BLOCK_BYTES);
    const length = readSync(fd, block, 0, end - start, start);
    const newline = block.subarray(0, length).lastIndexOf(NEWLINE);
    if (newline !== -1) return start + newline + 1;
  }
  return 0;
}

function lineEnd(fd, position, size) {
  const block = Buffer.allocUnsafe(BLOCK_BYTES);
  for (let start = position; start < size; start += BLOCK_BYTES) {
    const length = readSync(fd, block, 0, BLOCK_BYTES, start);
    const newline = block.subarray(0, length).indexOf(NEWLINE);
    if (newline !== -1) return start + newline;
  }
  return size;
}

// Returns where in a chunk the markers are, with at most one place per marker and line.
function hitsIn(chunk, needles) {
  const hits = [];
  for (const needle of needles) {
    for (let at = chunk.indexOf(needle); at !== -1; at = chunk.indexOf(needle, at)) {
      hits.push(at);
      at = chunk.indexOf(NEWLINE, at);
      if (at === -1) break;
    }
  }
  return hits.sort((a, b) => a - b);
}

// Finds the lines of a client's conversation log that contain any of the markers. A log can pass
// 1 GB, so this searches the raw bytes and decodes only the lines that match, one at a time.
export function* matchingLines(path, markers, from = 0) {
  const needles = markers.map((marker) => Buffer.from(marker));
  const overlap = Math.max(...needles.map(({ length }) => length)) - 1;
  const fd = openSync(path, 'r');
  try {
    const { size } = fstatSync(fd);
    const chunk = Buffer.allocUnsafe(Math.min(CHUNK_BYTES, Math.max(size - from, overlap + 1)));
    let end = 0;
    for (let position = from; position < size; position += chunk.length - overlap) {
      // The client can add to the log during the search. The next search finds what it adds.
      const length = readSync(fd, chunk, 0, Math.min(chunk.length, size - position), position);
      for (const hit of hitsIn(chunk.subarray(0, length), needles)) {
        if (position + hit < end) continue;
        const start = lineStart(fd, position + hit);
        end = lineEnd(fd, position + hit, size);
        const line = Buffer.allocUnsafe(end - start);
        readSync(fd, line, 0, line.length, start);
        yield line.toString('utf8');
      }
    }
  } finally {
    closeSync(fd);
  }
}

function* strings(value) {
  if (typeof value === 'string') yield value;
  else if (value && typeof value === 'object') for (const child of Object.values(value)) yield* strings(child);
}

export function* entriesIn(lines) {
  for (const line of lines) {
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue; // The client is still writing this line.
    }
    yield entry;
  }
}

export function* textsIn(lines) {
  for (const entry of entriesIn(lines)) {
    for (const text of strings(entry)) yield { text, at: Date.parse(entry.timestamp) };
  }
}
