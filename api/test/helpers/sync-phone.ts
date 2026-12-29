import { expect } from 'vitest';

interface Change {
  entityType: string;
  entityId: string;
  operation: 'upsert' | 'delete';
  data: Record<string, any> | null;
}
export interface SyncPage {
  changes: Change[];
  nextCursor: string;
  hasMore: boolean;
  reset: boolean;
}

/** A phone: it keeps what it was sent, and the cursor of the last page it saved. */
export class Phone {
  readonly data = new Map<string, Record<string, any>>();
  /** The roles and permissions (#285): kept apart from the data, with the number of times they were received. */
  access: Record<string, any> | null = null;
  accessCount = 0;
  /** Every change received, in order, as "type:id:operation". */
  received: string[] = [];
  cursor: string | undefined;

  constructor(
    private readonly fetchPage: (query: Record<string, string | number>) => Promise<{ status: number; body: SyncPage }>,
    private readonly limit = 100,
  ) {}

  /** Asks for the next page without saving it: the answer of a connection that is cut. */
  async ask(): Promise<SyncPage> {
    const res = await this.fetchPage({ limit: this.limit, ...(this.cursor ? { cursor: this.cursor } : {}) });
    expect({ status: res.status, body: res.status === 200 ? undefined : res.body }).toEqual({ status: 200 });
    return res.body;
  }

  save(page: SyncPage): void {
    if (page.reset) this.data.clear();
    for (const { entityType, entityId, operation, data } of page.changes) {
      if (entityType === 'access') {
        this.access = data;
        this.accessCount += 1;
        continue;
      }
      const key = `${entityType}:${entityId}`;
      this.received.push(`${key}:${operation}`);
      if (operation === 'delete') this.data.delete(key);
      else this.data.set(key, data!);
    }
    this.cursor = page.nextCursor;
  }

  async page(): Promise<SyncPage> {
    const page = await this.ask();
    this.save(page);
    return page;
  }

  /** A whole sync. Returns what this sync received. */
  async sync(): Promise<string[]> {
    this.received = [];
    for (let i = 0; i < 100; i++) if (!(await this.page()).hasMore) return this.received;
    throw new Error('The sync never ends');
  }
}
