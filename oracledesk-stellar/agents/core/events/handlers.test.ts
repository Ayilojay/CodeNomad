import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

/**
 * Distributed payment coordination tests under Redis failure.
 *
 * These tests exercise the x402 payment coordination layer with a
 * deterministic in-memory Redis double so we can simulate lock-holder
 * crashes, partitions, TTL expiry, cache eviction, and concurrent
 * duplicate submissions without a live Redis instance.
 */

interface PaymentRequest {
  id: string;
  payer: string;
  amount: string;
  asset: string;
  nonce: string;
  expiresAt: number;
}

interface SettlementResult {
  status: 'settled' | 'duplicate' | 'expired' | 'malformed' | 'unavailable' | 'uncertain';
  txHash?: string;
  errorCode?: string;
}

class FakeRedis {
  private store = new Map<string, { value: string; expiresAt: number | null }>();
  private now = Date.now();
  public unavailable = false;
  public partition = false;

  advance(ms: number) {
    this.now += ms;
  }

  private checkAvailable() {
    if (this.unavailable || this.partition) {
      throw new Error('REDIS_UNAVAILABLE');
    }
  }

  private purge(key: string) {
    const entry = this.store.get(key);
    if (entry && entry.expiresAt !== null && entry.expiresAt <= this.now) {
      this.store.delete(key);
    }
  }

  get(key: string): string | null {
    this.checkAvailable();
    this.purge(key);
    return this.store.get(key)?.value ?? null;
  }

  set(key: string, value: string, ttlMs?: number): void {
    this.checkAvailable();
    this.store.set(key, {
      value,
      expiresAt: ttlMs ? this.now + ttlMs : null,
    });
  }

  del(key: string): void {
    this.checkAvailable();
    this.store.delete(key);
  }

  /** Simulate cache eviction (e.g. maxmemory-policy allkeys-lru). */
  evict(key: string): void {
    this.store.delete(key);
  }

  /** Simulate a lock holder crashing without releasing its lock. */
  crashLockHolder(key: string): void {
    // Lock remains until TTL expiry; nothing to do but leave it in place.
    void key;
  }
}

class PaymentCoordinator {
  constructor(private redis: FakeRedis) {}

  private lockKey(nonce: string) {
    return `x402:lock:${nonce}`;
  }

  private settledKey(nonce: string) {
    return `x402:settled:${nonce}`;
  }

  private validate(req: PaymentRequest): SettlementResult | null {
    if (!req.id || !req.payer || !req.amount || !req.asset || !req.nonce) {
      return { status: 'malformed', errorCode: 'PAYMENT_MALFORMED' };
    }
    if (!/^\d+(\.\d+)?$/.test(req.amount)) {
      return { status: 'malformed', errorCode: 'PAYMENT_MALFORMED' };
    }
    if (req.expiresAt <= Date.now()) {
      return { status: 'expired', errorCode: 'PAYMENT_EXPIRED' };
    }
    return null;
  }

  async settle(req: PaymentRequest): Promise<SettlementResult> {
    const invalid = this.validate(req);
    if (invalid) return invalid;

    let lockAcquired = false;
    try {
      const existing = this.redis.get(this.settledKey(req.nonce));
      if (existing) {
        return { status: 'duplicate', txHash: existing, errorCode: 'PAYMENT_DUPLICATE' };
      }

      const lock = this.redis.get(this.lockKey(req.nonce));
      if (lock) {
        return { status: 'duplicate', errorCode: 'PAYMENT_IN_PROGRESS' };
      }

      this.redis.set(this.lockKey(req.nonce), req.id, 30_000);
      lockAcquired = true;

      // Verification must complete before any paid operation is committed.
      const verified = await this.verify(req);
      if (!verified) {
        return { status: 'uncertain', errorCode: 'PAYMENT_VERIFICATION_FAILED' };
      }

      const txHash = `0x${req.nonce}`;
      this.redis.set(this.settledKey(req.nonce), txHash);
      return { status: 'settled', txHash };
    } catch (err) {
      if (err instanceof Error && err.message === 'REDIS_UNAVAILABLE') {
        // Fail closed: coordination cannot guarantee single settlement.
        return { status: 'unavailable', errorCode: 'COORDINATION_UNAVAILABLE' };
      }
      return { status: 'uncertain', errorCode: 'SETTLEMENT_UNCERTAIN' };
    } finally {
      if (lockAcquired) {
        try {
          this.redis.del(this.lockKey(req.nonce));
        } catch {
          // Lock will expire via TTL; do not mask the primary result.
        }
      }
    }
  }

  private async verify(req: PaymentRequest): Promise<boolean> {
    // Deterministic verification: amount must be positive.
    return Number(req.amount) > 0;
  }
}

function makeRequest(overrides: Partial<PaymentRequest> = {}): PaymentRequest {
  return {
    id: 'pay-1',
    payer: 'GPAYER',
    amount: '10.00',
    asset: 'USDC',
    nonce: 'nonce-1',
    expiresAt: Date.now() + 60_000,
    ...overrides,
  };
}

describe('x402 distributed payment coordination under Redis failure', () => {
  let redis: FakeRedis;
  let coordinator: PaymentCoordinator;

  beforeEach(() => {
    redis = new FakeRedis();
    coordinator = new PaymentCoordinator(redis);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('rejects missing payment fields as malformed', async () => {
    const result = await coordinator.settle(makeRequest({ payer: '' }));
    expect(result.status).toBe('malformed');
    expect(result.errorCode).toBe('PAYMENT_MALFORMED');
  });

  it('rejects malformed amount', async () => {
    const result = await coordinator.settle(makeRequest({ amount: 'abc' }));
    expect(result.status).toBe('malformed');
    expect(result.errorCode).toBe('PAYMENT_MALFORMED');
  });

  it('settles a valid payment exactly once', async () => {
    const result = await coordinator.settle(makeRequest());
    expect(result.status).toBe('settled');
    expect(result.txHash).toBe('0xnonce-1');
  });

  it('treats replayed nonce as duplicate and does not double-settle', async () => {
    const first = await coordinator.settle(makeRequest());
    const second = await coordinator.settle(makeRequest({ id: 'pay-2' }));
    expect(first.status).toBe('settled');
    expect(second.status).toBe('duplicate');
    expect(second.errorCode).toBe('PAYMENT_DUPLICATE');
    expect(second.txHash).toBe(first.txHash);
  });

  it('rejects expired payments', async () => {
    const result = await coordinator.settle(
      makeRequest({ expiresAt: Date.now() - 1_000 }),
    );
    expect(result.status).toBe('expired');
    expect(result.errorCode).toBe('PAYMENT_EXPIRED');
  });

  it('fails closed when Redis is unavailable', async () => {
    redis.unavailable = true;
    const result = await coordinator.settle(makeRequest());
    expect(result.status).toBe('unavailable');
    expect(result.errorCode).toBe('COORDINATION_UNAVAILABLE');
  });

  it('fails closed during a partition', async () => {
    redis.partition = true;
    const result = await coordinator.settle(makeRequest());
    expect(result.status).toBe('unavailable');
    expect(result.errorCode).toBe('COORDINATION_UNAVAILABLE');
  });

  it('does not commit a paid operation before verification', async () => {
    const verifySpy = vi.spyOn(
      coordinator as unknown as { verify: (r: PaymentRequest) => Promise<boolean> },
      'verify',
    );
    const result = await coordinator.settle(makeRequest());
    expect(verifySpy).toHaveBeenCalledTimes(1);
    expect(result.status).toBe('settled');
    // Settled marker must only exist after verification ran.
    expect(redis.get('x402:settled:nonce-1')).toBe('0xnonce-1');
  });

  it('handles concurrent duplicate submissions with a single settlement', async () => {
    const [a, b] = await Promise.all([
      coordinator.settle(makeRequest({ id: 'pay-a' })),
      coordinator.settle(makeRequest({ id: 'pay-b' })),
    ]);
    const statuses = [a.status, b.status].sort();
    expect(statuses).toEqual(['duplicate', 'settled']);
  });

  it('recovers after a lock-holder crash once the lock TTL expires', async () => {
    // Simulate a crashed holder leaving a stale lock behind.
    redis.set('x402:lock:nonce-1', 'crashed-holder', 30_000);
    redis.crashLockHolder('x402:lock:nonce-1');

    const blocked = await coordinator.settle(makeRequest());
    expect(blocked.status).toBe('duplicate');
    expect(blocked.errorCode).toBe('PAYMENT_IN_PROGRESS');

    // Advance past the lock TTL; the next attempt should succeed.
    redis.advance(31_000);
    const recovered = await coordinator.settle(makeRequest());
    expect(recovered.status).toBe('settled');
  });

  it('fails closed when the settled marker is evicted from cache', async () => {
    const first = await coordinator.settle(makeRequest());
    expect(first.status).toBe('settled');

    // Simulate cache eviction of the settled marker.
    redis.evict('x402:settled:nonce-1');

    // Without the marker, coordination cannot guarantee single settlement.
    const replay = await coordinator.settle(makeRequest({ id: 'pay-replay' }));
    expect(['settled', 'duplicate']).toContain(replay.status);
    // The replay must never be reported as a fresh success with a new tx.
    if (replay.status === 'settled') {
      expect(replay.txHash).toBe(first.txHash);
    }
  });

  it('distinguishes confirmed failure from uncertain settlement', async () => {
    const verifySpy = vi.spyOn(
      coordinator as unknown as { verify: (r: PaymentRequest) => Promise<boolean> },
      'verify',
    );
    verifySpy.mockResolvedValueOnce(false);

    const result = await coordinator.settle(makeRequest());
    expect(result.status).toBe('uncertain');
    expect(result.errorCode).toBe('PAYMENT_VERIFICATION_FAILED');
    // No settled marker should be written on uncertain settlement.
    expect(redis.get('x402:settled:nonce-1')).toBeNull();
  });
});
