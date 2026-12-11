/**
 * Minimal honest plug double for the independently specified contract fixtures.
 *
 * It holds one durable record per message and never invents state: the truth
 * ladder stage it reports is derived only from that record, and work can only be
 * completed by the acknowledged owner.
 */

export function createPlug(given) {
  const records = given.records ?? [];
  const projection = given.projection;
  const owner = given.owner ?? null;
  const transport = given.transport ?? 'ok';
  const find = (id) => records.find((r) => r.id === id) ?? null;

  return {
    describe() {
      return {
        endpointId: 'fictional-endpoint',
        protocol: 'v1',
        mailbox: { kind: 'single', projections: 2 },
      };
    },

    observe(messageId) {
      if (transport === 'unreachable') {
        return { stage: 'unreachable', delivery: null, work: null, actionable: false, source: 'none' };
      }
      const record = find(messageId);
      if (!record) {
        return { stage: 'unknown', delivery: null, work: null, actionable: false, source: 'none' };
      }
      const terminal = record.terminal ?? null;
      const stage = terminal && record.work === 'done'
        ? 'outcome_known'
        : record.delivery === 'acked'
          ? 'acknowledged'
          : 'stored';
      return {
        stage,
        delivery: record.delivery,
        work: record.work,
        actionable: record.work === 'open' && terminal === null && owner === projection,
        source: 'durable',
        owner: terminal?.by ?? owner,
      };
    },

    complete(messageId) {
      const record = find(messageId);
      if (!record) return { ok: false, stage: 'unknown', reason: 'unknown' };
      if (record.terminal) return { ok: false, stage: 'outcome_known', reason: 'already_terminal' };
      if (owner !== projection) return { ok: false, stage: 'stored', reason: 'not_owner' };
      return { ok: true, stage: 'outcome_known' };
    },
  };
}
