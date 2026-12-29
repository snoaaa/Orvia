/** One Server-Sent Event frame (WHATWG "event stream" format, #258). */
export interface SseFrame {
  /** The `event:` field; `message` when the frame has none. */
  event: string;
  /** The `data:` lines joined with a line feed. */
  data: string;
}

/**
 * Incremental parser of a text/event-stream body. Feed it decoded text in any chunking (a frame may be split
 * anywhere, lines end with LF, CRLF or CR); it returns the frames completed by each chunk. Comment lines (`: ...`)
 * and the `id`/`retry` fields are ignored. A frame without any `data:` line is dropped.
 */
export class SseParser {
  private buffer = '';
  private event = '';
  private dataLines: string[] = [];
  private lastWasCr = false;

  push(chunk: string): SseFrame[] {
    let text = chunk;
    // A CRLF split between two chunks must not look like a CR followed by an empty line.
    if (this.lastWasCr && text.startsWith('\n')) text = text.slice(1);
    if (text.length > 0) this.lastWasCr = text.endsWith('\r');
    this.buffer += text;

    const frames: SseFrame[] = [];
    let start = 0;
    for (let i = 0; i < this.buffer.length; i += 1) {
      const ch = this.buffer[i];
      if (ch !== '\n' && ch !== '\r') continue;
      const line = this.buffer.slice(start, i);
      if (ch === '\r' && this.buffer[i + 1] === '\n') i += 1;
      start = i + 1;
      const frame = this.consumeLine(line);
      if (frame) frames.push(frame);
    }
    this.buffer = this.buffer.slice(start);
    return frames;
  }

  /** The stream ended: a last frame not closed by a blank line is not delivered (per the SSE specification). */
  end(): void {
    this.buffer = '';
    this.event = '';
    this.dataLines = [];
    this.lastWasCr = false;
  }

  private consumeLine(line: string): SseFrame | null {
    if (line === '') {
      if (this.dataLines.length === 0) {
        this.event = '';
        return null;
      }
      const frame: SseFrame = { event: this.event || 'message', data: this.dataLines.join('\n') };
      this.event = '';
      this.dataLines = [];
      return frame;
    }
    if (line.startsWith(':')) return null;
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'event') this.event = value;
    else if (field === 'data') this.dataLines.push(value);
    return null;
  }
}
