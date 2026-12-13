'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const collector = require('../payload/dist/meter-collector');

const {
  recordModelCalls,
  loadPricingLedger,
  flushPricingLedger,
  compactPricingLedgerAtPath,
  getPricingLedgerPath,
  getLedgerJournalPath,
  pruneLedgerCallsByRetention,
  resetPricingLedgerStateForTest,
  LEDGER_RETENTION_DAYS,
} = collector;

function makeTempAgDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-ledger-journal-'));
}

function useGlobalAgDir(dir) {
  const prev = process.env.AG_DIR;
  process.env.AG_DIR = dir;
  resetPricingLedgerStateForTest();
  return () => {
    process.env.AG_DIR = prev;
    resetPricingLedgerStateForTest();
  };
}

function finalCall(overrides = {}) {
  const now = Date.now();
  return {
    callId: 'call-' + Math.random().toString(36).slice(2),
    source: 'desktop',
    model: 'gemini-test',
    inputTokens: 100,
    outputTokens: 20,
    cacheReadTokens: 0,
    totalTokens: 120,
    status: 'final',
    timestamp: now,
    created_at: new Date(now).toISOString(),
    ...overrides,
  };
}

test('global hot path appends changed records to journal instead of rewriting a full snapshot', () => {
  const dir = makeTempAgDir();
  const restore = useGlobalAgDir(dir);
  try {
    const snapshotPath = getPricingLedgerPath();
    const journalPath = getLedgerJournalPath(snapshotPath);

    for (let i = 0; i < 5; i += 1) {
      const res = recordModelCalls([finalCall({ callId: `hot-${i}` })], {});
      assert.equal(res.ok, true);
      assert.equal(res.changed, true);
    }

    // 热路径只产生追加日志，不产生/重写全量快照
    assert.equal(fs.existsSync(journalPath), true, 'journal should exist');
    assert.equal(fs.existsSync(snapshotPath), false, 'snapshot must not be rewritten on every append');
    const lines = fs.readFileSync(journalPath, 'utf8').trim().split('\n');
    assert.equal(lines.length, 5);
    for (const line of lines) {
      const rec = JSON.parse(line);
      assert.ok(rec.callId.startsWith('hot-'));
    }

    // journal 体积与变更量同阶，而不是整个账本的 O(n) 重写
    const journalSize = fs.statSync(journalPath).size;
    assert.ok(journalSize < 20_000, `journal should stay small for 5 records, got ${journalSize}`);
  } finally {
    restore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('journal replay reconstructs the ledger after a simulated process restart', () => {
  const dir = makeTempAgDir();
  const restore = useGlobalAgDir(dir);
  try {
    recordModelCalls([finalCall({ callId: 'replay-1', inputTokens: 111 })], {});
    recordModelCalls([finalCall({ callId: 'replay-2', inputTokens: 222 })], {});
    flushPricingLedger();

    // 模拟新进程：清空内存缓存后重新加载
    resetPricingLedgerStateForTest();
    const ledger = loadPricingLedger();
    assert.equal(ledger.calls['replay-1'].inputTokens, 111);
    assert.equal(ledger.calls['replay-2'].inputTokens, 222);
  } finally {
    restore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('replaying the same callId keeps the newest version (last-write-wins by updatedAt)', () => {
  const dir = makeTempAgDir();
  const restore = useGlobalAgDir(dir);
  try {
    const base = finalCall({ callId: 'same-id', inputTokens: 10, totalTokens: 30, outputTokens: 20 });
    recordModelCalls([base], {});
    // 用量真实增长才会触发既有合并校准
    recordModelCalls([{ ...base, inputTokens: 999, totalTokens: 1019, outputTokens: 1000 }], {});
    flushPricingLedger();

    resetPricingLedgerStateForTest();
    const ledger = loadPricingLedger();
    assert.equal(ledger.calls['same-id'].inputTokens, 999);
    assert.equal(ledger.calls['same-id'].outputTokens, 1000);
  } finally {
    restore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('replay tolerates a torn final journal line from a crash', () => {
  const dir = makeTempAgDir();
  const restore = useGlobalAgDir(dir);
  try {
    recordModelCalls([finalCall({ callId: 'good-1' })], {});
    flushPricingLedger();
    const journalPath = getLedgerJournalPath(getPricingLedgerPath());
    fs.appendFileSync(journalPath, JSON.stringify(finalCall({ callId: 'good-2' })) + '\n', 'utf8');
    // 模拟崩溃时只写入半行
    fs.appendFileSync(journalPath, '{"callId":"torn-','utf8');

    resetPricingLedgerStateForTest();
    const ledger = loadPricingLedger();
    assert.ok(ledger.calls['good-1']);
    assert.ok(ledger.calls['good-2']);
    assert.equal(ledger.calls['torn-'], undefined);
  } finally {
    restore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('compaction folds journal into a compact marker snapshot and clears the journal', () => {
  const dir = makeTempAgDir();
  const restore = useGlobalAgDir(dir);
  try {
    recordModelCalls([finalCall({ callId: 'c-1' })], {});
    recordModelCalls([finalCall({ callId: 'c-2' })], {});
    flushPricingLedger();

    const result = compactPricingLedgerAtPath(dir, { retentionDays: LEDGER_RETENTION_DAYS });
    assert.equal(result.ok, true, result.error);
    assert.equal(result.after, 2);
    assert.equal(result.journalCleared, true);

    const snapshotPath = getPricingLedgerPath(dir);
    const rawText = fs.readFileSync(snapshotPath, 'utf8');
    assert.ok(rawText.startsWith('{'), 'snapshot should be compact JSON');
    assert.ok(!rawText.includes('\n  "version"'), 'snapshot must not be 2-space indented');
    const raw = JSON.parse(rawText);
    assert.equal(raw.storageFormat, 'compact-journal-v1');
    assert.deepEqual(Object.keys(raw.calls).sort(), ['c-1', 'c-2']);
    assert.equal(fs.statSync(getLedgerJournalPath(snapshotPath)).size, 0);

    // 压缩后仍可正常加载
    resetPricingLedgerStateForTest();
    const ledger = loadPricingLedger(dir);
    assert.deepEqual(Object.keys(ledger.calls).sort(), ['c-1', 'c-2']);
  } finally {
    restore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('compaction applies the retention window and prunes old per-call detail', () => {
  const dir = makeTempAgDir();
  const now = Date.now();
  const oldIso = new Date(now - 60 * 864e5).toISOString();
  const recentIso = new Date(now - 2 * 864e5).toISOString();
  const snapshot = {
    version: '1.0.0',
    updatedAt: new Date(now).toISOString(),
    calls: {
      old_call: { callId: 'old_call', timestamp: now - 60 * 864e5, created_at: oldIso, inputTokens: 1 },
      recent_call: { callId: 'recent_call', timestamp: now - 2 * 864e5, created_at: recentIso, inputTokens: 2 },
      timeless_call: { callId: 'timeless_call', inputTokens: 3 },
    },
  };
  fs.writeFileSync(getPricingLedgerPath(dir), JSON.stringify(snapshot, null, 2), 'utf8');

  const result = compactPricingLedgerAtPath(dir, { now, retentionDays: 45 });
  assert.equal(result.ok, true, result.error);
  assert.equal(result.removedByAge, 1);
  assert.equal(result.after, 2);

  const ledger = loadPricingLedger(dir);
  assert.equal(ledger.calls.old_call, undefined);
  assert.ok(ledger.calls.recent_call);
  assert.ok(ledger.calls.timeless_call, 'records without a timestamp must be retained');
});

test('default retention is 14 days (2x the 7-day weekly quota window)', () => {
  assert.equal(LEDGER_RETENTION_DAYS, 14);
  const now = Date.now();
  const dir = makeTempAgDir();
  try {
    const snapshot = {
      version: '1.0.0',
      updatedAt: new Date(now).toISOString(),
      calls: {
        d20: { callId: 'd20', timestamp: now - 20 * 864e5, inputTokens: 1 },
        d10: { callId: 'd10', timestamp: now - 10 * 864e5, inputTokens: 2 },
        d7: { callId: 'd7', timestamp: now - 7 * 864e5, inputTokens: 3 },
      },
    };
    fs.writeFileSync(getPricingLedgerPath(dir), JSON.stringify(snapshot), 'utf8');
    // 不传 retentionDays，走生产默认值
    const result = compactPricingLedgerAtPath(dir, { now });
    assert.equal(result.ok, true, result.error);
    assert.equal(result.removedByAge, 1);
    assert.equal(result.after, 2);
    const ledger = loadPricingLedger(dir);
    assert.equal(ledger.calls.d20, undefined);
    assert.ok(ledger.calls.d10);
    assert.ok(ledger.calls.d7);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('retention helper keeps exactly records at/after the cutoff', () => {
  const now = 1_000_000_000_000;
  const cutoff = now - 45 * 864e5;
  const { calls, removed } = pruneLedgerCallsByRetention({
    a: { callId: 'a', timestamp: cutoff - 1 },
    b: { callId: 'b', timestamp: cutoff },
    c: { callId: 'c', timestamp: now },
    d: { callId: 'd' },
  }, cutoff);
  assert.equal(removed, 1);
  assert.deepEqual(Object.keys(calls).sort(), ['b', 'c', 'd']);
});

test('global ingestion gate blocks stale transcript replay but explicit agDir keeps full history', () => {
  const globalDir = makeTempAgDir();
  const restore = useGlobalAgDir(globalDir);
  const oldTs = Date.now() - 60 * 864e5;
  const oldIso = new Date(oldTs).toISOString();
  try {
    const blocked = recordModelCalls([finalCall({ callId: 'ancient', timestamp: oldTs, created_at: oldIso })], {});
    assert.equal(blocked.changed, false);
    assert.equal(fs.existsSync(getLedgerJournalPath(getPricingLedgerPath())), false);

    const kept = recordModelCalls([finalCall({ callId: 'fresh' })], {});
    assert.equal(kept.changed, true);
  } finally {
    restore();
    fs.rmSync(globalDir, { recursive: true, force: true });
  }

  // 显式目录（测试 / 离线 / 定向）不受全局保留闸门影响，维持历史全量契约
  const explicitDir = makeTempAgDir();
  try {
    const res = recordModelCalls([finalCall({ callId: 'ancient-explicit', timestamp: oldTs, created_at: oldIso })], { agDir: explicitDir });
    assert.equal(res.changed, true);
    const ledger = loadPricingLedger(explicitDir);
    assert.ok(ledger.calls['ancient-explicit']);
    assert.equal(fs.existsSync(getPricingLedgerPath(explicitDir)), true, 'explicit dir keeps synchronous snapshot');
  } finally {
    fs.rmSync(explicitDir, { recursive: true, force: true });
  }
});

test('compaction caps speed samples per model while retaining token records', () => {
  const dir = makeTempAgDir();
  const restore = useGlobalAgDir(dir);
  try {
    const now = Date.now();
    const calls = [];
    for (let i = 0; i < 205; i += 1) {
      calls.push(finalCall({
        callId: `speed-${i}`,
        modelExactId: 'model-speed-x',
        timestamp: now - (205 - i) * 1000,
        tps: 40 + i,
        ttftSec: 1.2,
        durationSec: 3.4,
      }));
    }
    recordModelCalls(calls, {});
    flushPricingLedger();

    const result = compactPricingLedgerAtPath(dir, { retentionDays: 0 });
    assert.equal(result.ok, true, result.error);
    const ledger = loadPricingLedger(dir);
    assert.equal(Object.keys(ledger.calls).length, 205, 'all token records retained');
    const speedBearing = Object.values(ledger.calls).filter((c) => c.tps != null).length;
    assert.equal(speedBearing, 200, 'only the newest 200 speed samples keep metrics');
  } finally {
    restore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('explicit agDir path still writes a synchronous full snapshot for offline/test callers', () => {
  const dir = makeTempAgDir();
  try {
    const res = recordModelCalls([finalCall({ callId: 'snap-1' })], { agDir: dir });
    assert.equal(res.ok, true);
    const snapshot = JSON.parse(fs.readFileSync(getPricingLedgerPath(dir), 'utf8'));
    assert.ok(snapshot.calls['snap-1']);
    assert.equal(fs.existsSync(getLedgerJournalPath(getPricingLedgerPath(dir))), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
