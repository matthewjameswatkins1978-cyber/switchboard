/**
 * Defective plug double: the split-mailbox bug expressed as an implementation.
 *
 * It answers from the local projection only. Delivery state is visible, so it
 * happily offers work that the durable record already finished, and it lets any
 * projection complete work it merely owns locally. The contract fixtures are
 * expected to fail on this double; if they pass, the fixtures are checking
 * nothing.
 */

export function createPlug(given) {
  const records = given.records ?? [];
  const projection = given.projection;
  const transport = given.transport ?? 'ok';
  const find = (id) => records.find((r) => r.id === id) ?? null;

  return {
    describe() {
      return {
        endpointId: 'fictional-endpoint',
        protocol: 'v1',
        mailbox: { kind: 'split', projections: 2 },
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
      // Never consults the durable terminal record: the projection answers first.
      return {
        stage: record.delivery === 'acked' ? 'acknowledged' : 'stored',
        delivery: record.delivery,
        work: 'open',
        actionable: true,
        source: 'local',
      };
    },

    complete(messageId) {
      const record = find(messageId);
      if (!record) return { ok: false, stage: 'unknown', reason: 'unknown' };
      return { ok: true, stage: 'outcome_known' };
    },
  };
}
