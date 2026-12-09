/**
 * SWB-RECOVERY-FINAL-001 — independent client integration evidence.
 *
 * Drives the explicitly selected Pi client checkout and commit against the REAL local server of this consolidated
 * candidate: startServer() boots the actual app — HTTP socket on 127.0.0.1,
 * Bearer auth, MCP Streamable HTTP /mcp route — with an in-memory SQLite
 * database and synthetic data. No hosted call, no external service; loopback
 * only.
 *
 * This is execution evidence from the server lane: Pi 2's own integrated tests
 * (7/7 at 30c7829, 1/1 at 88456e2) remain their evidence; this proves the pair
 * on the consolidated tree from this side.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pathToFileURL } from 'node:url';
import { dirname, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { startServer } from '../../src/server/node-server.js';
import { BudgetManager } from '../../src/operations/budget.js';

// Optional cross-repository qualification: ordinary CI has no Pi checkout.
// Explicitly supply a clean checkout and its exact commit; never silently
// test an unrelated local revision or a machine-specific path.
const modulePath = process.env.SWB_CLIENT_MODULE;
const expectedSha = process.env.SWB_CLIENT_SHA;
const pairingSuite = modulePath || expectedSha ? describe : describe.skip;
const PROJECT = 'proj-pair';
const SENDER = 'pair-sender';
const RECEIVER = 'pair-receiver';
const SENDER_TOKEN = 'pair-sender-token-' + 'a'.repeat(20);
const RECEIVER_TOKEN = 'pair-receiver-token-' + 'b'.repeat(20);
const TOTAL = 30;
const PAGE = 25;

let boot: Awaited<ReturnType<typeof startServer>>;
let baseUrl: string;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let client: any;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let senderClient: any;

pairingSuite('Pi client against the real local server (explicit revision)', () => {
beforeAll(async () => {
  if (!modulePath || !expectedSha || !/^[0-9a-f]{40}$/i.test(expectedSha)) {
    throw new Error('Set SWB_CLIENT_MODULE and SWB_CLIENT_SHA (full commit hash)');
  }
  const absolute = resolve(modulePath);
  const git = (...args: string[]) => execFileSync('git', ['-C', dirname(absolute), ...args], { encoding: 'utf8' }).trim();
  const actualSha = git('rev-parse', 'HEAD');
  if (actualSha !== expectedSha || git('status', '--porcelain')) {
    throw new Error('Pi checkout must be clean at the exact requested SHA: ' + expectedSha + '; observed ' + actualSha);
  }
  console.log('MEASURE clientSHA=' + actualSha);
  const CLIENT_MODULE = pathToFileURL(absolute).href;
  boot = await startServer({
    port: 0,
    host: '127.0.0.1',
    databasePath: ':memory:',
    housekeepingIntervalMs: 0,
  });
  if (!boot.server.listening) {
    await new Promise<void>((resolve) => boot.server.once('listening', () => resolve()));
  }
  const address = boot.server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  baseUrl = `http://127.0.0.1:${port}`;

  const auth = boot.authService;
  await auth.createProject(PROJECT, 'Pairing');
  await auth.registerEndpoint(PROJECT, SENDER, 'Sender', 'agent');
  await auth.registerEndpoint(PROJECT, RECEIVER, 'Receiver', 'agent');
  await auth.issueToken(PROJECT, SENDER, SENDER_TOKEN, ['read', 'write']);
  await auth.issueToken(PROJECT, RECEIVER, RECEIVER_TOKEN, ['read', 'write']);

  const { createSwitchboardClient } = await import(CLIENT_MODULE);
  client = createSwitchboardClient({ baseUrl, tokenProvider: async () => RECEIVER_TOKEN });
  senderClient = createSwitchboardClient({ baseUrl, tokenProvider: async () => SENDER_TOKEN });

  // Seed a realistic mailbox through the wire itself.
  for (let i = 1; i <= TOTAL; i++) {
    const res = await senderClient.sendMessage({
      id: `pair-msg-${i}`,
      recipientType: 'endpoint',
      recipientId: RECEIVER,
      kind: 'chat/text.v1',
      subject: `pairing ${i}`,
      payload: { text: `body ${i}` },
    });
    if (!res.ok) throw new Error(`seed send ${i} failed: ${JSON.stringify(res.error)}`);
  }
}, 60_000);

afterAll(async () => {
  if (boot) await new Promise<void>((resolve) => boot.server.close(() => resolve()));
});

  it('negotiates tools and finds the full expected set', async () => {
    const tools = await client.listTools();
    expect(tools.ok).toBe(true);
    expect(tools.result.compatible).toBe(true);
    expect(tools.result.missing).toEqual([]);
  });

  it('pulls the whole mailbox through paged watermark reads, then reaches a caught-up floor', async () => {
    const seen: number[] = [];
    let since = 0;
    let pages = 0;
    for (;;) {
      const res = await client.getInbox({ limit: PAGE, sinceSequence: since });
      expect(res.ok).toBe(true);
      const body = res.result;
      expect(body.total).toBeNull(); // watermark path: no COUNT
      for (const d of body.deliveries) seen.push(d.deliverySequence);
      pages++;
      if (!body.hasMore) {
        expect(body.nextSince).toBe(Math.max(...seen));
        break;
      }
      since = body.nextSince;
      expect(pages).toBeLessThan(10);
    }
    expect(seen).toHaveLength(TOTAL);
    expect(new Set(seen).size).toBe(TOTAL); // no duplicates across pages
    expect([...seen].sort((a, b) => a - b)).toEqual(seen); // ordered

    // Caught up: the floor. Zero rows, watermark echoed, no advice when healthy.
    const idle = await client.getInbox({ limit: PAGE, sinceSequence: Math.max(...seen) });
    expect(idle.ok).toBe(true);
    expect(idle.result.deliveries).toHaveLength(0);
    expect(idle.result.hasMore).toBe(false);
    expect(idle.result.nextSince).toBe(Math.max(...seen));
    expect(idle.result.advice).toBeUndefined();
  });

  it('round-trips the server-issued cursor byte-for-byte against the integer read', async () => {
    const paged = await client.getInbox({ limit: 10, sinceSequence: 0 });
    expect(paged.ok).toBe(true);
    const token = paged.result.nextCursor;
    expect(typeof token).toBe('string');
    expect(token).not.toMatch(/^cursor:/); // opaque base64, not a fabricated shape

    const byToken = await client.getInbox({ limit: 10, sinceCursor: token });
    const byInt = await client.getInbox({ limit: 10, sinceSequence: paged.result.nextSince });
    expect(byToken.ok).toBe(true);
    expect(byInt.ok).toBe(true);
    expect(byToken.result.deliveries).toEqual(byInt.result.deliveries);
    expect(byToken.result.nextCursor).toBe(byInt.result.nextCursor);
  });

  it('integer wins when both watermark forms are sent', async () => {
    const paged = await client.getInbox({ limit: 10, sinceSequence: 0 });
    const both = await client.getInbox({
      limit: 10,
      sinceSequence: 0, // authoritative
      sinceCursor: paged.result.nextCursor, // would start later; must be ignored
    });
    expect(both.ok).toBe(true);
    expect(both.result.deliveries[0].deliverySequence).toBe(1);
  });

  it('surfaces budget pressure as advice and nothing when healthy', async () => {
    // Push the project to 100% of its request ceiling; the same poll reports advice.
    await BudgetManager.getInstance().setLimits(boot.db, PROJECT, { maxRequests: 1 });
    const pressured = await client.getInbox({ limit: 5, sinceSequence: 0 });
    expect(pressured.ok).toBe(true);
    expect(pressured.result.advice).toBeDefined();
    expect(pressured.result.advice.recommendedNextPollMs).toBeGreaterThanOrEqual(60_000);
    expect(Number.isInteger(pressured.result.advice.recommendedNextPollMs)).toBe(true);
    console.log(`MEASURE clientAdvice recommendedNextPollMs=${pressured.result.advice.recommendedNextPollMs}`);
    await BudgetManager.getInstance().setLimits(boot.db, PROJECT, { maxRequests: 100_000 });
    const calm = await client.getInbox({ limit: 5, sinceSequence: 0 });
    expect(calm.ok).toBe(true);
    expect(calm.result.advice).toBeUndefined();
  });

  it('refuses a cursor the server never issued — terminal, loud, mailbox untouched', async () => {
    const before = await client.getInbox({ limit: PAGE, sinceSequence: 0 });
    const refused = await client.getInbox({ limit: PAGE, sinceCursor: 'cursor:5' });
    expect(refused.ok).toBe(false);
    // Terminal: the client classifies it non-retryable whatever label it maps
    // the plain-text error to (TOOL_REFUSED on the merged client line).
    expect(refused.error.retryable).toBe(false);
    expect(refused.error.detail ?? refused.error.hint ?? '').toContain(
      'since_cursor is not a cursor this server issued'
    );
    console.log(`MEASURE foreignCursorWireCode=${refused.error.code}`);
    // The mailbox and watermark are exactly where the caller left them.
    const after = await client.getInbox({ limit: PAGE, sinceSequence: 0 });
    expect(after.result.deliveries).toEqual(before.result.deliveries);
  });

  it('acks through the wire and acknowledged mail leaves the default stream', async () => {
    const page = await client.getInbox({ limit: 1, sinceSequence: 0 });
    const first = page.result.deliveries[0];
    const ack = await client.acknowledge({
      messageId: first.id,
      senderId: first.senderId,
      note: 'pairing ack',
    });
    expect(ack.ok).toBe(true);
    const again = await client.getInbox({ limit: PAGE, sinceSequence: 0 });
    expect(again.result.deliveries.some((d: { id: string }) => d.id === first.id)).toBe(false);
  });
});
