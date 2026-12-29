/**
 * Incremental Server-Sent Events parser (#259), pure and free of React Native imports so it runs under `node --test`.
 *
 * Follows the WHATWG rules the API stream relies on (#258): lines end with LF, CRLF or CR (a terminator may be split
 * across two chunks), a line starting with `:` is a comment (the 15 s `: keep-alive`), several `data:` lines of one
 * event are joined with `\n`, and an event is dispatched by the blank line that ends it. An event cut off by the end of
 * the connection (no blank line) is never dispatched: its data may be truncated.
 */

export interface SseEvent {
  /** The `event:` field; `message` when the server did not name it. */
  event: string;
  /** The `data:` lines joined with `\n`. */
  data: string;
  /** The last `id:` field, when sent. */
  id?: string;
}

export interface SseParseResult {
  /** The events completed by this chunk, in order. */
  events: SseEvent[];
  /** True when the chunk held any line at all (event, field or comment): the connection is alive. */
  sawActivity: boolean;
}

export interface SseParser {
  /** Feeds decoded text; returns the events it completed. */
  push(chunk: string): SseParseResult;
}

export function createSseParser(): SseParser {
  let buffer = "";
  let atStart = true;
  let eventName = "";
  let dataLines: string[] = [];
  let lastId: string | undefined;

  function dispatch(events: SseEvent[]): void {
    if (dataLines.length > 0) {
      events.push({
        event: eventName || "message",
        data: dataLines.join("\n"),
        ...(lastId !== undefined ? { id: lastId } : {}),
      });
    }
    eventName = "";
    dataLines = [];
  }

  function handleLine(line: string, events: SseEvent[]): void {
    if (line === "") {
      dispatch(events);
      return;
    }
    if (line.startsWith(":")) return;

    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);

    if (field === "event") eventName = value;
    else if (field === "data") dataLines.push(value);
    else if (field === "id" && !value.includes("\0")) lastId = value;
    // `retry` and unknown fields are ignored.
  }

  return {
    push(chunk: string): SseParseResult {
      if (atStart && chunk.length > 0) {
        buffer += chunk.charCodeAt(0) === 0xfeff ? chunk.slice(1) : chunk;
        atStart = false;
      } else {
        buffer += chunk;
      }

      const events: SseEvent[] = [];
      let sawActivity = false;
      let start = 0;
      let i = 0;
      while (i < buffer.length) {
        const ch = buffer[i];
        if (ch !== "\n" && ch !== "\r") {
          i += 1;
          continue;
        }
        // A trailing CR may be the first half of a CRLF: wait for the next chunk to know.
        if (ch === "\r" && i === buffer.length - 1) break;

        handleLine(buffer.slice(start, i), events);
        sawActivity = true;
        i += ch === "\r" && buffer[i + 1] === "\n" ? 2 : 1;
        start = i;
      }
      buffer = buffer.slice(start);
      return { events, sawActivity };
    },
  };
}
