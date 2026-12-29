import { BadRequestException, Injectable } from '@nestjs/common';
import { Prisma, type SyncEntityType } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import type { AuthenticatedUser } from '../../auth/types/authenticated-user.js';
import { PrismaService } from '../../database/prisma.service.js';
import { DEFAULT_SYNC_PAGE_SIZE, type ListChangesQueryDto } from '../dto/list-changes-query.dto.js';
import { type SyncData, SyncItemEntity, SyncPageEntity } from '../entities/sync-page.entity.js';
import { decodeSyncCursor, encodeSyncCursor, SYNC_ENTITY_TYPES, type SyncCursor } from '../utils/sync-cursor.util.js';
import { syncSourceFor } from '../utils/sync-sources.util.js';

type Tx = Prisma.TransactionClient;

interface Feed {
  id: string;
  lastSeq: number;
  reconciledAt: Date;
}

/** While a device reads page after page, the list is not compared again more often than this. */
export const RECONCILE_EVERY_MS = 60_000;
const WRITE_CHUNK = 500;

/**
 * Differential sync (#284). Every user has a list of what they can see, one row per item with the number (`seq`) of
 * its latest change. A sync first compares the list with what the user can see now, numbers the differences, then
 * returns the rows numbered after the cursor. Comparing, rather than writing a change from every place that edits
 * something, means that no cause can be forgotten: an edit, a deletion, a new rule, a role change.
 */
@Injectable()
export class SyncFeedService {
  constructor(private readonly prisma: PrismaService) {}

  async listChanges(actor: AuthenticatedUser, query: ListChangesQueryDto): Promise<SyncPageEntity> {
    const sent = query.cursor === undefined ? null : decodeSyncCursor(query.cursor);
    if (query.cursor !== undefined && !sent) throw new BadRequestException('Invalid cursor');
    const limit = query.limit ?? DEFAULT_SYNC_PAGE_SIZE;

    return this.prisma.$transaction(
      async (tx) => {
        let feed = await this.lockFeed(tx, actor.id);
        // Another user's cursor, or a list that was recreated: the numbers mean nothing here.
        const known = sent !== null && sent.feedId === feed.id && (sent.page?.to ?? sent.from) <= feed.lastSeq;
        const cursor: SyncCursor = known ? sent : { feedId: feed.id, from: 0 };

        if (!cursor.page || Date.now() - feed.reconciledAt.getTime() >= RECONCILE_EVERY_MS) {
          feed = await this.reconcile(tx, actor, feed);
        }
        const page = await this.readPage(tx, actor, feed, cursor, limit);
        return new SyncPageEntity({ ...page, reset: sent !== null && !known });
      },
      { maxWait: 10_000, timeout: 60_000 },
    );
  }

  /** The user's list, created on their first sync, locked until the end of the transaction. */
  private async lockFeed(tx: Tx, userId: string): Promise<Feed> {
    // Not INSERT IGNORE: its shared lock on an existing row would make two devices of a user deadlock.
    await tx.$executeRaw`
      INSERT INTO sync_feeds (user_id, id) VALUES (${userId}, ${randomUUID()}) ON DUPLICATE KEY UPDATE user_id = user_id`;
    const [feed] = await tx.$queryRaw<Feed[]>`
      SELECT id, last_seq AS lastSeq, reconciled_at AS reconciledAt
      FROM sync_feeds WHERE user_id = ${userId} FOR UPDATE`;
    return feed;
  }

  /** Brings the list up to date with what `actor` can see now. */
  private async reconcile(tx: Tx, actor: AuthenticatedUser, feed: Feed): Promise<Feed> {
    const known = await tx.syncFeedItem.findMany({ where: { userId: actor.id } });
    const knownByType = new Map(SYNC_ENTITY_TYPES.map((type) => [type, new Map<string, (typeof known)[number]>()]));
    for (const item of known) knownByType.get(item.entityType)?.set(item.entityId, item);

    const now = new Date();
    let seq = feed.lastSeq;
    const lost: Record<string, string[]> = { space: [], document: [] };
    const changed: Prisma.Sql[] = [];
    const change = (type: SyncEntityType, id: string, hash: string, firstSeq: number, deletedAt: Date | null) =>
      changed.push(Prisma.sql`(${actor.id}, ${type}, ${id}, ${hash}, ${seq}, ${firstSeq}, ${deletedAt})`);

    for (const type of SYNC_ENTITY_TYPES) {
      const before = knownByType.get(type)!;
      const visible = await syncSourceFor(type, actor).snapshot(tx, actor);
      for (const [id, hash] of visible) {
        const item = before.get(id);
        if (item && !item.deletedAt && item.fingerprint === hash) continue;
        seq += 1;
        change(type, id, hash, item && !item.deletedAt ? item.firstSeq : seq, null);
      }
      for (const [id, item] of before) {
        if (item.deletedAt || visible.has(id)) continue;
        seq += 1;
        change(type, id, item.fingerprint, item.firstSeq, now);
        lost[type]?.push(id);
      }
    }

    for (let i = 0; i < changed.length; i += WRITE_CHUNK) {
      await tx.$executeRaw`
        INSERT INTO sync_feed_items (user_id, entity_type, entity_id, fingerprint, seq, first_seq, deleted_at)
        VALUES ${Prisma.join(changed.slice(i, i + WRITE_CHUNK))} AS new
        ON DUPLICATE KEY UPDATE fingerprint = new.fingerprint, seq = new.seq, first_seq = new.first_seq,
          deleted_at = new.deleted_at`;
    }
    // #285: what the user lost is no longer chosen for offline use on their devices, whatever made them lose it.
    const lostOr: Prisma.OfflineSelectionWhereInput[] = [
      ...(lost.space.length > 0 ? [{ spaceId: { in: lost.space } }] : []),
      ...(lost.document.length > 0 ? [{ documentId: { in: lost.document } }] : []),
    ];
    if (lostOr.length > 0) {
      await tx.offlineSelection.deleteMany({
        where: {
          device: { userId: actor.id },
          OR: lostOr,
        },
      });
    }
    await tx.syncFeed.update({ where: { userId: actor.id }, data: { lastSeq: seq, reconciledAt: now } });
    return { ...feed, lastSeq: seq, reconciledAt: now };
  }

  /**
   * The next changes after `cursor`. A list is read parents first, by type then id, up to the number it had on its
   * first page. What appears while it is being read waits for the next list, or a message could come without its
   * conversation; what changes meanwhile is sent again there.
   */
  private async readPage(tx: Tx, actor: AuthenticatedUser, feed: Feed, cursor: SyncCursor, limit: number) {
    const { from, page } = cursor;
    const to = page?.to ?? feed.lastSeq;
    const afterTypes = page ? SYNC_ENTITY_TYPES.slice(SYNC_ENTITY_TYPES.indexOf(page.type) + 1) : [];
    const rows = await tx.syncFeedItem.findMany({
      where: {
        userId: actor.id,
        seq: { gt: from },
        firstSeq: { lte: to },
        // A first sync has nothing to remove from the device.
        ...(from === 0 ? { deletedAt: null } : {}),
        ...(page
          ? afterTypes.length > 0
            ? {
                OR: [
                  { entityType: page.type, entityId: { gt: page.id } },
                  { entityType: { in: afterTypes } },
                ],
              }
            : { entityType: page.type, entityId: { gt: page.id } }
          : {}),
      },
      select: { entityType: true, entityId: true, deletedAt: true },
      orderBy: [{ entityType: 'asc' }, { entityId: 'asc' }],
      take: limit + 1,
    });
    const items = rows.slice(0, limit);

    const data: Partial<Record<SyncEntityType, Map<string, SyncData>>> = {};
    for (const type of SYNC_ENTITY_TYPES) {
      const ids = items.filter((i) => i.entityType === type && !i.deletedAt).map((i) => i.entityId);
      if (ids.length > 0) data[type] = await syncSourceFor(type, actor).load(tx, actor, ids);
    }
    const changes = items.map(({ entityType, entityId }) => {
      // Without content, the user lost it since the list was compared: the device must not keep it.
      const content = data[entityType]?.get(entityId) ?? null;
      return new SyncItemEntity({ entityType, entityId, operation: content ? 'upsert' : 'delete', data: content });
    });

    const last = items.at(-1);
    if (rows.length > limit && last) {
      const next = { feedId: feed.id, from, page: { to, type: last.entityType, id: last.entityId } };
      return { changes, nextCursor: encodeSyncCursor(next), hasMore: true };
    }
    return { changes, nextCursor: encodeSyncCursor({ feedId: feed.id, from: to }), hasMore: feed.lastSeq > to };
  }
}
