/**
 * Append-only journal of raw accounting events, so a reconciliation can be
 * stopped anywhere and continued, and keeps working after the RPC has dropped
 * old events. One JSON object per line:
 *
 *   {"journal":1,"contract":"C...","network":"..."}   header, first line
 *   {"event":{...}}                                   one event, raw XDR
 *   {"cursor":"..."}                                  everything before it is in
 *
 * A page is written as its events followed by its cursor. If the process dies
 * in between, the next run resumes from the previous cursor and fetches that
 * page again: events are identified by their RPC id, so the repeats add
 * nothing. Only an unfinished last line is ever discarded; damage anywhere
 * else is an error.
 */
import { closeSync, existsSync, fsyncSync, openSync, readFileSync, truncateSync, writeSync } from "node:fs";
import type { RawEvent } from "./record.js";

export interface Identity {
  contract: string;
  network: string;
}

const sameEvent = (a: RawEvent, b: RawEvent): boolean =>
  a.ledger === b.ledger && a.closedAt === b.closedAt && a.value === b.value && a.topic.join() === b.topic.join();

export class Journal {
  private readonly byId = new Map<string, RawEvent>();
  cursor?: string;

  private constructor(private readonly path: string) {}

  static open(path: string, identity: Identity): Journal {
    const journal = new Journal(path);
    const bytes = existsSync(path) ? readFileSync(path) : Buffer.alloc(0);
    const end = bytes.lastIndexOf(0x0a) + 1;
    if (end < bytes.length) truncateSync(path, end);
    const lines = bytes.subarray(0, end).toString("utf8").split("\n").slice(0, -1);
    if (lines.length === 0) {
      journal.append([JSON.stringify({ journal: 1, contract: identity.contract, network: identity.network })]);
      return journal;
    }
    lines.forEach((line, i) => {
      let entry: Record<string, unknown>;
      try {
        entry = JSON.parse(line) as Record<string, unknown>;
      } catch {
        throw new Error(`${path}:${i + 1} is damaged; move the journal away and rebuild it from RPC or a backup`);
      }
      if (i === 0) {
        if (entry.journal !== 1) throw new Error(`${path} is not an accounting journal`);
        if (entry.contract !== identity.contract || entry.network !== identity.network) {
          throw new Error(`${path} belongs to ${String(entry.contract)} on "${String(entry.network)}"`);
        }
      } else if (typeof entry.cursor === "string") {
        journal.cursor = entry.cursor;
      } else if (entry.event) {
        journal.accept(entry.event as RawEvent);
      } else {
        throw new Error(`${path}:${i + 1} is neither an event nor a cursor`);
      }
    });
    return journal;
  }

  get events(): RawEvent[] {
    return [...this.byId.values()];
  }

  /** Stores a page and then its cursor. Returns how many events were new. */
  commit(page: RawEvent[], cursor: string): number {
    const fresh = page.filter((e) => this.accept(e));
    if (fresh.length > 0 || cursor !== this.cursor) {
      this.append([...fresh.map((event) => JSON.stringify({ event })), JSON.stringify({ cursor })]);
      this.cursor = cursor;
    }
    return fresh.length;
  }

  private accept(e: RawEvent): boolean {
    const seen = this.byId.get(e.id);
    if (seen && !sameEvent(seen, e)) {
      throw new Error(`event ${e.id} was delivered with contents that differ from the journal; check the RPC endpoint and network`);
    }
    if (!seen) this.byId.set(e.id, e);
    return !seen;
  }

  private append(lines: string[]): void {
    const fd = openSync(this.path, "a");
    try {
      writeSync(fd, lines.map((l) => `${l}\n`).join(""));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  }
}
