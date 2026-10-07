// The direct transport's resume verdict (B340): a durable slot that resumed
// behind the last transaction this consumer applied — a database restored
// from a snapshot, a lagging standby promoted — is history rewound, and the
// sink hears "not resumed". Over a fake driver: the fork's subscribe
// callbacks are called by hand, and `handle.position` is what the fork read
// for the connect. No Postgres.
import type {
  Sql,
  SubscribeInfo,
  TransactionChange,
  TransactionInfo,
} from 'postgres';
import { test } from '../runtime.ts';
import { assertEq } from './util.ts';
import {
  DirectTransport,
  type TransportSink,
} from '../../src/client/transport.ts';

type Consume = (
  changes: AsyncIterable<TransactionChange>,
  info: TransactionInfo,
) => Promise<void>;

function fakeDriver() {
  const calls: {
    consume?: Consume;
    subscribed?: (info: SubscribeInfo) => void;
  } = {};
  const handle = {
    position: null as string | null,
    quietMs: 0,
    slot: 'app_slot',
    unsubscribe() {},
  };
  // A tagged-template call (the slot holder check) finds nobody.
  const sql = Object.assign(() => Promise.resolve([]), {
    options: { publications: 'cosmo', subscribe_raw: false, parsers: {} },
    subscribe: (
      _event: string,
      consume: Consume,
      subscribed: (info: SubscribeInfo) => void,
    ) => {
      calls.consume = consume;
      calls.subscribed = subscribed;
      handle.position = '0/100';
      subscribed({ slot: 'app_slot', resumed: false });
      return Promise.resolve(handle);
    },
  });
  return { sql: sql as unknown as Sql, calls, handle };
}

const empty: AsyncIterable<TransactionChange> = {
  async *[Symbol.asyncIterator]() {},
};

function tx(end: string): TransactionInfo {
  return {
    xid: 1,
    streaming: false,
    lsn: end,
    end,
    date: new Date(0),
    ack() {},
  };
}

test('transport: a durable slot resumed behind the last applied commit is not resumed (B340)', async () => {
  const { sql, calls, handle } = fakeDriver();
  const heard: boolean[] = [];
  const sink = {
    consume: () => Promise.resolve(),
    subscribed: (info: { resumed: boolean }) => heard.push(info.resumed),
  } as unknown as TransportSink;
  const transport = new DirectTransport(sql, 'cosmo', 'app_slot');
  await transport.start(sink);
  assertEq(heard, [false], 'the first connect created the slot');

  // A reconnect before anything was applied has nothing to compare.
  calls.subscribed!({ slot: 'app_slot', resumed: true });
  assertEq(heard.at(-1), true, 'nothing applied: resumed as the fork said');

  await calls.consume!(empty, tx('0/400'));
  await calls.consume!(empty, tx('0/300')); // never moves the mark back
  // An ordinary reconnect: the slot confirmed everything applied.
  handle.position = '0/400';
  calls.subscribed!({ slot: 'app_slot', resumed: true });
  assertEq(heard.at(-1), true, 'at the last commit: resumed');

  // A snapshot restore: the slot came back behind it.
  handle.position = '0/250';
  calls.subscribed!({ slot: 'app_slot', resumed: true });
  assertEq(heard.at(-1), false, 'behind: history rewound');
  // The verdict starts over with the new history.
  calls.subscribed!({ slot: 'app_slot', resumed: true });
  assertEq(heard.at(-1), true, 'nothing applied since the reset');

  // The fork's own "not resumed" (a recreated slot) passes through.
  calls.subscribed!({ slot: 'app_slot', resumed: false });
  assertEq(heard.at(-1), false, 'recreated');
  transport.stop();
});
