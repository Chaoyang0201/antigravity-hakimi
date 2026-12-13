'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { safeWriteJsonSync, safeReadJsonSync } = require('./meter-storage');
const {
  resolveEffectivePlanStatus,
  parseUserPlanStatus,
  normalizeModelId,
  resolveStableModelId,
  isValidSpeedSample,
  MAX_SPEED_SAMPLES_PER_MODEL
} = require('./meter-core');
const {
  normalizeEmailKey,
  loadQuotaCycleStore,
  saveQuotaCycleStore,
  reconcileAccountQuotaCycles,
  buildQuotaCycleSummary,
  updateAccountQuotaShareConfig,
  manualResetAccountQuotaCycle,
} = require('./meter-quota-cycle');

const MAX_REMOTE_HOST_STATUS_CACHE = 32;
const TOKEN_HISTORY_CACHE_TTL_MS = 60000;

function setBoundedMap(map, key, value, maxSize, shouldSkipEvict = null) {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  if (map.size <= maxSize) return;
  for (const [oldKey, oldVal] of map.entries()) {
    if (map.size <= maxSize) break;
    if (oldKey === key) continue;
    if (typeof shouldSkipEvict === 'function' && shouldSkipEvict(oldVal)) continue;
    map.delete(oldKey);
  }
}

/**
 * 规范化模型标识符（小写且去掉 proto 常见 MODEL_ 前缀）
 * @param {string} raw
 * @returns {string}
 */
function normalizeModelKeyForCap(raw) {
  if (raw === null || raw === undefined) return '';
  return String(raw).trim().toLowerCase().replace(/^model_/, '');
}

/**
 * 读取正整数能力数值；非正数或非法值统一返回 null
 * @param {unknown} v
 * @returns {number|null}
 */
function toPositiveIntOrNull(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

/**
 * 读取非负整数能力数值（如 minThinkingBudget/maxOutputTokens 为 0）
 * @param {unknown} v
 * @returns {number|null}
 */
function toNonNegativeIntOrNull(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

/**
 * 解析 LanguageServerService.GetAvailableModels 响应为安全能力映射表
 * 仅提取数值/枚举/标签元数据，绝不保留敏感或无关负载
 * @param {object|null|undefined} raw
 * @returns {Record<string, object>}
 */
function parseAvailableModelsResponse(raw) {
  const out = Object.create(null);
  const modelsObj = raw?.response?.models || raw?.models || (raw && typeof raw === 'object' && !Array.isArray(raw) && !raw.userStatus ? raw : null);
  if (!modelsObj || typeof modelsObj !== 'object') return out;

  const entries = Array.isArray(modelsObj)
    ? modelsObj.map(item => [item?.model || item?.modelId || item?.id || '', item])
    : Object.entries(modelsObj);

  for (const [entryKey, d] of entries) {
    if (!d || typeof d !== 'object') continue;
    const rawId = String(d.model || d.modelId || entryKey || '').trim();
    if (!rawId) continue;
    const normKey = normalizeModelKeyForCap(rawId);
    const entry = {
      modelId: rawId,
      normalizedId: normKey,
      displayName: typeof d.displayName === 'string' && d.displayName.trim() ? d.displayName.trim() : null,
      maxTokens: toPositiveIntOrNull(d.maxTokens ?? d.max_tokens),
      maxOutputTokens: toNonNegativeIntOrNull(d.maxOutputTokens ?? d.max_output_tokens),
      thinkingBudget: toNonNegativeIntOrNull(d.thinkingBudget ?? d.thinking_budget),
      minThinkingBudget: toNonNegativeIntOrNull(d.minThinkingBudget ?? d.min_thinking_budget),
      thinkingLevel: typeof (d.thinkingLevel ?? d.thinking_level) === 'string' ? (d.thinkingLevel ?? d.thinking_level) : null,
      supportsModelInfoOverride: typeof (d.supportsModelInfoOverride ?? d.supports_model_info_override) === 'boolean'
        ? Boolean(d.supportsModelInfoOverride ?? d.supports_model_info_override)
        : null,
      modelProvider: typeof (d.modelProvider ?? d.model_provider) === 'string' ? (d.modelProvider ?? d.model_provider) : null,
      disabled: typeof d.disabled === 'boolean' ? d.disabled : null,
      recommended: typeof d.recommended === 'boolean' ? d.recommended : null,
      tagTitle: typeof (d.tagTitle ?? d.tag_title) === 'string' ? (d.tagTitle ?? d.tag_title).trim() : null,
      tagDescription: typeof (d.tagDescription ?? d.tag_description) === 'string' ? (d.tagDescription ?? d.tag_description).trim() : null,
      capabilitySource: 'get_available_models'
    };
    if (normKey) out[normKey] = entry;
    if (entryKey && normalizeModelKeyForCap(entryKey) && !out[normalizeModelKeyForCap(entryKey)]) {
      out[normalizeModelKeyForCap(entryKey)] = entry;
    }
  }
  return out;
}

/**
 * 将 GetAvailableModels 的能力字段安全合并到 cascadeModelConfigs
 * 不做按模型名称猜上限；缺失能力保持 null
 */
function mergeModelCapabilitiesIntoConfigs(configs, availableMap = null, stepCapsMap = null) {
  const list = Array.isArray(configs) ? configs.slice() : [];
  const availEntries = availableMap && typeof availableMap === 'object' ? Object.values(availableMap) : [];
  const stepEntries = stepCapsMap && typeof stepCapsMap === 'object' ? Object.values(stepCapsMap) : [];

  const lookupCap = (candidates, label) => {
    for (const c of candidates) {
      const k = normalizeModelKeyForCap(c);
      if (!k) continue;
      if (availableMap?.[k]) return availableMap[k];
      if (stepCapsMap?.[k]) return stepCapsMap[k];
    }
    const cleanLbl = typeof label === 'string' ? label.trim().toLowerCase() : '';
    if (cleanLbl) {
      const aMatches = availEntries.filter(e => e?.displayName && e.displayName.toLowerCase() === cleanLbl);
      if (aMatches.length === 1) return aMatches[0];
      const sMatches = stepEntries.filter(e => e?.displayName && e.displayName.toLowerCase() === cleanLbl);
      if (sMatches.length === 1) return sMatches[0];
    }
    return null;
  };

  const merged = list.map(cfg => {
    if (!cfg || typeof cfg !== 'object') return cfg;
    const cap = lookupCap([cfg.modelId, cfg.model, cfg.modelOrAlias?.model, cfg.modelOrAlias?.alias], cfg.label || cfg.modelDisplayName);
    if (!cap) return cfg;
    const next = { ...cfg };
    if (next.maxTokens == null && cap.maxTokens != null) next.maxTokens = cap.maxTokens;
    if (next.maxOutputTokens == null && cap.maxOutputTokens != null) next.maxOutputTokens = cap.maxOutputTokens;
    if (next.thinkingBudget == null && cap.thinkingBudget != null) next.thinkingBudget = cap.thinkingBudget;
    if (next.minThinkingBudget == null && cap.minThinkingBudget != null) next.minThinkingBudget = cap.minThinkingBudget;
    if (!next.thinkingLevel && cap.thinkingLevel) next.thinkingLevel = cap.thinkingLevel;
    if (next.supportsModelInfoOverride == null && cap.supportsModelInfoOverride != null) {
      next.supportsModelInfoOverride = cap.supportsModelInfoOverride;
    }
    if (!next.modelProvider && cap.modelProvider) next.modelProvider = cap.modelProvider;
    if (!next.capabilitySource && cap.capabilitySource) next.capabilitySource = cap.capabilitySource;
    if (next.disabled === undefined && cap.disabled !== null) next.disabled = cap.disabled;
    if (!next.tagTitle && cap.tagTitle) next.tagTitle = cap.tagTitle;
    if (!next.tagDescription && cap.tagDescription) next.tagDescription = cap.tagDescription;
    return next;
  });

  return merged;
}

function sanitizeCascadeModelConfig(c) {
  if (!c || typeof c !== 'object') return null;
  const tagTitle = typeof c.tagTitle === 'string' ? c.tagTitle.trim() : '';
  const tagDesc = typeof c.tagDescription === 'string' ? c.tagDescription.trim() : '';
  const isTagUnavailable = /unavailable|disabled|不可用/i.test(tagTitle);
  const isUnavail = Boolean(
    c.unavailable === true ||
    c.isUnavailable === true ||
    c.status === 'unavailable' ||
    c.disabled === true ||
    c.enabled === false ||
    isTagUnavailable
  );
  const isHist = Boolean(
    c.isHistorical === true ||
    c.historical === true ||
    c.deprecated === true ||
    c.isDeprecated === true ||
    (typeof c.label === 'string' && /\(legacy\)|\(deprecated\)|\(old\)/i.test(c.label))
  );
  return {
    modelId: c.modelId || c.model || '',
    label: c.label || c.modelDisplayName || c.modelId || '',
    modelOrAlias: c.modelOrAlias || null,
    value: c.value !== undefined ? c.value : undefined,
    modelAlias: c.modelAlias !== undefined ? c.modelAlias : undefined,
    quotaInfo: c.quotaInfo ? {
      remainingFraction: typeof c.quotaInfo.remainingFraction === 'number' ? c.quotaInfo.remainingFraction : null,
      resetTime: c.quotaInfo.resetTime || null
    } : null,
    tagTitle: tagTitle || null,
    tagDescription: tagDesc || null,
    contextWindowOptions: Array.isArray(c.contextWindowOptions) ? c.contextWindowOptions : undefined,
    maxTokens: toPositiveIntOrNull(c.maxTokens ?? c.max_tokens),
    maxOutputTokens: toNonNegativeIntOrNull(c.maxOutputTokens ?? c.max_output_tokens),
    thinkingBudget: toNonNegativeIntOrNull(c.thinkingBudget ?? c.thinking_budget),
    minThinkingBudget: toNonNegativeIntOrNull(c.minThinkingBudget ?? c.min_thinking_budget),
    thinkingLevel: typeof (c.thinkingLevel ?? c.thinking_level) === 'string' ? (c.thinkingLevel ?? c.thinking_level) : null,
    supportsModelInfoOverride: typeof (c.supportsModelInfoOverride ?? c.supports_model_info_override) === 'boolean'
      ? Boolean(c.supportsModelInfoOverride ?? c.supports_model_info_override)
      : null,
    modelProvider: typeof (c.modelProvider ?? c.model_provider) === 'string' ? (c.modelProvider ?? c.model_provider) : null,
    capabilitySource: typeof c.capabilitySource === 'string' ? c.capabilitySource : null,
    unavailable: isUnavail,
    unavailabilityReason: c.unavailabilityReason || c.disabledReason || c.reason || (isUnavail ? (tagDesc || tagTitle || null) : null),
    notice: c.notice || c.clientNotice || c.warning || (!isUnavail && tagTitle ? `${tagTitle}${tagDesc ? `：${tagDesc}` : ''}` : null),
    isHistorical: isHist,
    releaseDate: c.releaseDate || null,
    family: c.family || null,
    effort: c.effort || null
  };
}

let cachedTokenHistory = null;
let cachedTokenHistoryAt = 0;
let cachedLocalTokenBase = null;
const archiveFileCache = new Map();
const activeRemoteTokenSyncTasks = new Map();
const lastRemoteTokenSyncMetaByHost = new Map();

function readArchiveJsonCached(filePath, backupPath) {
  try {
    if (!fs.existsSync(filePath)) {
      archiveFileCache.delete(filePath);
      return { exists: false, ok: false, data: null };
    }
    const st = fs.statSync(filePath);
    const cached = archiveFileCache.get(filePath);
    if (cached && cached.size === st.size && cached.mtimeMs === st.mtimeMs) {
      return { exists: true, ok: true, data: cached.data };
    }
    const res = safeReadJsonSync(filePath, null, { backupPath });
    if (res.exists && res.ok && res.data && typeof res.data === 'object') {
      setBoundedMap(archiveFileCache, filePath, { size: st.size, mtimeMs: st.mtimeMs, data: res.data }, 16);
    }
    return res;
  } catch {
    return safeReadJsonSync(filePath, null, { backupPath });
  }
}

function formatLocalDateKey(dateObj) {
  const y = dateObj.getFullYear();
  const m = String(dateObj.getMonth() + 1).padStart(2, '0');
  const d = String(dateObj.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

// 检查是否为 SQLite 伴生文件或临时文件
function isCompanionOrTempFile(fileName) {
  const lower = fileName.toLowerCase();
  return lower.endsWith('-wal') ||
         lower.endsWith('-shm') ||
         lower.endsWith('-journal') ||
         lower.endsWith('.tmp') ||
         lower.endsWith('.lock') ||
         lower.endsWith('.bak');
}

// 尝试安全读取 LanguageServer 的 GetUserStatus

// ============================================================================
// 逐请求已计价账本持久化、合成数据隔离与幂等入账
//
// 存储形态：pricing_ledger_v1.json 为压缩快照（compact JSON），
// pricing_ledger_v1.journal.jsonl 为自上次压缩以来的追加变更日志。
// 热路径只把变更记录 append 到 journal（O(变更字节)），避免每来一条调用就
// JSON.stringify + 整文件原子重写数百 MB 快照；journal 达到阈值或发现旧的
// 大体积缩进快照时，再折叠为新快照并清空 journal。
// ============================================================================
let cachedLedger = null;
let pendingLedgerFlushTimer = null;
let pendingJournalEntries = new Map();
let lastLedgerFlushAt = 0;
const STREAMING_LEDGER_DEBOUNCE_MS = 1500;
const STREAMING_LEDGER_MAX_DELAY_MS = 2500;

// 逐请求明细的热保留窗口：账本的唯一时间敏感消费方是拼车主周期归因，其最长窗口为
// weekly（7 天，见 meter-quota-cycle.js 的 WEEKLY_WINDOW_MS）；历史总量 / 52 周热力图
// 由 transcript 扫描与 token_usage_archive_v2 按天归档承担，不依赖本账本的逐请求明细。
// 取 14 天 = 2 个最长窗口，为窗口起点反推（resetMs - windowMs）、时钟偏移与延迟的
// transcript/SSH 回填留出余量，同时把稳态体积封顶在近两周工作集。
const LEDGER_RETENTION_DAYS = 14;
// journal 超过该体积即触发折叠压缩（约 8MB / 1.3 万条），把全量快照重写
// 频率从「每 2–5 秒一次」降到每天约一次。
const LEDGER_JOURNAL_MAX_BYTES = 8 * 1024 * 1024;
// 启动时发现超过该体积且仍是旧缩进格式的快照，后台做一次迁移压缩。
const LEDGER_INITIAL_COMPACT_BYTES = 4 * 1024 * 1024;
const LEDGER_SNAPSHOT_FORMAT = 'compact-journal-v1';
let ledgerCompactionScheduled = false;
let ledgerCompactionRunning = false;
let ledgerCompactionTimer = null;

function getLedgerJournalPath(p) {
  return String(p).replace(/\.json$/i, '') + '.journal.jsonl';
}

function appendLedgerJournal(p, entries) {
  if (!Array.isArray(entries) || !entries.length) return { ok: true, appended: 0 };
  try {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    const chunk = entries.map((rec) => JSON.stringify(rec)).join('\n') + '\n';
    fs.appendFileSync(getLedgerJournalPath(p), chunk, 'utf8');
    return { ok: true, appended: entries.length };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
}

// 读取并回放 journal；末尾可能存在崩溃造成的半行，逐行容错跳过。
function readLedgerJournalEntries(p) {
  let content = '';
  try {
    content = fs.readFileSync(getLedgerJournalPath(p), 'utf8');
  } catch {
    return [];
  }
  if (!content.trim()) return [];
  const entries = [];
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const rec = JSON.parse(trimmed);
      if (rec && typeof rec === 'object' && rec.callId && !isSyntheticCall(rec.callId, rec)) {
        entries.push(rec);
      }
    } catch {
      // 容忍 torn write：跳过无法解析的行（通常只是最后半行）
    }
  }
  return entries;
}

function replayLedgerJournal(ledger, p) {
  if (!ledger || typeof ledger !== 'object' || !ledger.calls) return 0;
  const entries = readLedgerJournalEntries(p);
  for (const rec of entries) {
    const id = rec.callId;
    const existing = ledger.calls[id];
    // 同 ID 以 updatedAt 较新者为准，避免压缩/截断崩溃窗口里的旧日志覆盖新记录
    if (existing && Number(existing.updatedAt || 0) > Number(rec.updatedAt || 0)) continue;
    ledger.calls[id] = rec;
  }
  return entries.length;
}

function pruneLedgerCallsByRetention(calls, cutoffMs) {
  const kept = {};
  let removed = 0;
  for (const [id, rec] of Object.entries(calls || {})) {
    if (!rec || typeof rec !== 'object') {
      kept[id] = rec;
      continue;
    }
    const ts = getCallSortTimestamp(rec);
    if (ts > 0 && ts < cutoffMs) {
      removed += 1;
      continue;
    }
    kept[id] = rec;
  }
  return { calls: kept, removed };
}

function flushPricingLedger() {
  if (pendingLedgerFlushTimer) {
    clearTimeout(pendingLedgerFlushTimer);
    pendingLedgerFlushTimer = null;
  }
  if (pendingJournalEntries.size === 0) {
    return { ok: true, flushed: false };
  }
  const entries = Array.from(pendingJournalEntries.values());
  pendingJournalEntries.clear();
  const p = getPricingLedgerPath();
  const appendRes = appendLedgerJournal(p, entries);
  if (appendRes.ok) {
    lastLedgerFlushAt = Date.now();
    scheduleLedgerCompactionIfNeeded(p);
    return { ok: true, flushed: true, appended: appendRes.appended };
  }
  // 追加失败时放回待写集合，等待下一次 flush 重试（后到的更新会覆盖同 ID）
  for (const rec of entries) {
    if (rec && rec.callId) pendingJournalEntries.set(rec.callId, rec);
  }
  return { ...appendRes, flushed: false };
}

// 把快照 + journal 折叠为紧凑快照，按保留窗口裁剪，随后清空 journal。
// 显式传入目录/文件路径时不触碰全局缓存，供测试与离线工具使用。
function compactPricingLedgerAtPath(overridePathOrDir, options = {}) {
  const p = getPricingLedgerPath(overridePathOrDir);
  const now = Number.isFinite(Number(options.now)) ? Number(options.now) : Date.now();
  const retentionDays = options.retentionDays === undefined
    ? LEDGER_RETENTION_DAYS
    : Number(options.retentionDays);

  const ledger = loadPricingLedger(p);
  if (ledger && ledger.__corrupted) {
    return { ok: false, error: ledger.__error || '账本已损坏，已阻止压缩覆盖', path: p };
  }
  const before = Object.keys(ledger.calls || {}).length;
  let calls = ledger.calls || {};
  const prunedSpeed = pruneExcessSpeedSamples(calls);

  let removedByAge = 0;
  if (Number.isFinite(retentionDays) && retentionDays > 0) {
    const cutoffMs = now - retentionDays * 86400000;
    const pruned = pruneLedgerCallsByRetention(calls, cutoffMs);
    calls = pruned.calls;
    removedByAge = pruned.removed;
  }

  const compactLedger = {
    version: ledger.version || '1.0.0',
    updatedAt: new Date(now).toISOString(),
    storageFormat: LEDGER_SNAPSHOT_FORMAT,
    calls,
  };
  const saveRes = safeWriteJsonSync(p, compactLedger, {
    indent: 0,
    validate: (data) => data && typeof data === 'object' && typeof data.calls === 'object',
  });
  if (!saveRes.ok) {
    return { ok: false, phase: saveRes.phase, error: saveRes.error || '压缩快照写入失败', path: p };
  }

  // 快照已原子替换；JS 单线程保证写入与下面的 journal 清空之间不会插入其它变更。
  // 即使清空失败，下次回放也是同 ID 新者胜，不会产生错误数据。
  let journalCleared = false;
  try {
    fs.writeFileSync(getLedgerJournalPath(p), '', 'utf8');
    journalCleared = true;
  } catch {}

  return {
    ok: true,
    path: p,
    ledger: compactLedger,
    before,
    after: Object.keys(calls).length,
    removedByAge,
    prunedSpeed: Boolean(prunedSpeed),
    bytesWritten: saveRes.bytesWritten,
    journalCleared,
  };
}

function compactGlobalPricingLedger(options = {}) {
  try { flushPricingLedger(); } catch {}
  const p = getPricingLedgerPath();
  const res = compactPricingLedgerAtPath(p, options);
  if (res.ok) {
    cachedLedger = res.ledger;
  }
  return res;
}

function scheduleLedgerCompaction(reason) {
  if (ledgerCompactionScheduled || ledgerCompactionRunning) return;
  ledgerCompactionScheduled = true;
  ledgerCompactionTimer = setTimeout(() => {
    ledgerCompactionTimer = null;
    ledgerCompactionScheduled = false;
    if (ledgerCompactionRunning) return;
    ledgerCompactionRunning = true;
    try {
      compactGlobalPricingLedger({ reason });
    } catch {
      // 压缩失败保持原快照+journal 可用，下次阈值/启动再试
    } finally {
      ledgerCompactionRunning = false;
    }
  }, 1500);
  if (typeof ledgerCompactionTimer.unref === 'function') ledgerCompactionTimer.unref();
}

function scheduleLedgerCompactionIfNeeded(p) {
  try {
    const st = fs.statSync(getLedgerJournalPath(p));
    if (st.size >= LEDGER_JOURNAL_MAX_BYTES) scheduleLedgerCompaction('journal-size');
  } catch {}
}

function resetPricingLedgerStateForTest() {
  if (pendingLedgerFlushTimer) {
    clearTimeout(pendingLedgerFlushTimer);
    pendingLedgerFlushTimer = null;
  }
  if (ledgerCompactionTimer) {
    clearTimeout(ledgerCompactionTimer);
    ledgerCompactionTimer = null;
  }
  pendingJournalEntries.clear();
  cachedLedger = null;
  lastLedgerFlushAt = 0;
  ledgerCompactionScheduled = false;
  ledgerCompactionRunning = false;
}

function isSyntheticCall(callId, call = {}) {
  if (!callId) return false;
  const sId = String(callId).toLowerCase();
  const cId = String(call?.cascadeId || '').toLowerCase();
  return sId.startsWith('test_') ||
         sId.startsWith('fixture_') ||
         sId.startsWith('synthetic_') ||
         sId.includes('desktop_response_001') ||
         cId.includes('verify') ||
         cId.includes('test') ||
         cId.includes('mock');
}

function getPricingLedgerPath(overridePathOrDir) {
  if (overridePathOrDir) {
    if (overridePathOrDir.endsWith('.json')) return overridePathOrDir;
    return path.join(overridePathOrDir, 'pricing_ledger_v1.json');
  }
  if (process.env.AG_DIR) {
    return path.join(process.env.AG_DIR, 'pricing_ledger_v1.json');
  }
  const home = process.env.USERPROFILE || os.homedir();
  return path.join(home, '.gemini', 'antigravity', 'pricing_ledger_v1.json');
}

function quarantineSyntheticCalls(overridePathOrDir) {
  const p = getPricingLedgerPath(overridePathOrDir);
  const qPath = p.replace('pricing_ledger_v1.json', 'pricing_ledger_quarantine.json');
  if (!fs.existsSync(p)) return { quarantinedCount: 0 };

  try {
    const readRes = safeReadJsonSync(p, null);
    if (!readRes.ok || !readRes.data || typeof readRes.data !== 'object') {
      return { quarantinedCount: 0 };
    }
    const raw = readRes.data;
    const calls = raw.calls || {};
    const quarantined = {};
    const kept = {};

    for (const [id, call] of Object.entries(calls)) {
      if (isSyntheticCall(id, call)) {
        quarantined[id] = call;
      } else {
        kept[id] = call;
      }
    }

    const qCount = Object.keys(quarantined).length;
    if (qCount > 0) {
      let qData = { version: '1.0.0', quarantinedAt: new Date().toISOString(), calls: {} };
      if (fs.existsSync(qPath)) {
        const qRead = safeReadJsonSync(qPath, null);
        if (qRead.ok && qRead.data && typeof qRead.data === 'object') {
          qData = qRead.data;
        }
      }
      qData.calls = { ...qData.calls, ...quarantined };
      safeWriteJsonSync(qPath, qData);

      raw.calls = kept;
      raw.updatedAt = new Date().toISOString();
      const saveRes = safeWriteJsonSync(p, raw);
      if (saveRes.ok && cachedLedger && cachedLedger.calls) {
        cachedLedger.calls = kept;
      }
    }
    return { quarantinedCount: qCount };
  } catch {
    return { quarantinedCount: 0 };
  }
}

function loadPricingLedger(overridePathOrDir) {
  if (!overridePathOrDir && cachedLedger && !cachedLedger.__corrupted) return cachedLedger;
  const p = getPricingLedgerPath(overridePathOrDir);
  const def = { version: '1.0.0', updatedAt: '', calls: {} };
  const bakPath = p.replace(/\.json$/i, '') + '.bak.json';
  const readRes = safeReadJsonSync(p, null, {
    backupPath: bakPath,
    validate: (data) => data && typeof data === 'object' && typeof data.calls === 'object'
  });

  if (!readRes.exists) {
    // 快照可能尚未由压缩生成（热路径只追加 journal），仍需回放 journal
    const ledger = { ...def };
    replayLedgerJournal(ledger, p);
    if (!overridePathOrDir) cachedLedger = ledger;
    return ledger;
  }

  if (readRes.corrupted && !readRes.recoveredFromBackup) {
    // 文件存在但损坏且无备份可恢复，绝不能当作正常空数据覆盖
    return {
      version: '1.0.0',
      updatedAt: '',
      calls: {},
      __corrupted: true,
      __corruptedPath: p,
      __error: readRes.error
    };
  }

  const raw = readRes.data || def;
  const ledger = { version: raw.version || '1.0.0', updatedAt: raw.updatedAt || '', calls: raw.calls || {} };
  let hasSynthetic = false;
  for (const [id, call] of Object.entries(ledger.calls)) {
    if (isSyntheticCall(id, call)) {
      hasSynthetic = true;
      break;
    }
  }
  if (hasSynthetic) {
    quarantineSyntheticCalls(overridePathOrDir);
    const cleanedRes = safeReadJsonSync(p, null);
    if (cleanedRes.ok && cleanedRes.data && typeof cleanedRes.data === 'object') {
      ledger.calls = cleanedRes.data.calls || {};
      ledger.updatedAt = cleanedRes.data.updatedAt || '';
    }
  }

  // 回放自上次压缩以来的追加变更（全局与显式目录均做，journal 不存在时为空操作）
  replayLedgerJournal(ledger, p);

  // 正常落盘数据建立自动滚动备份，供损坏时恢复
  if (!readRes.corrupted && fs.existsSync(p)) {
    try {
      if (!fs.existsSync(bakPath) || Math.random() < 0.1) {
        fs.copyFileSync(p, bakPath);
      }
    } catch {}
  }

  if (!overridePathOrDir) {
    cachedLedger = ledger;
    // 旧版全量缩进大快照：后台折叠为紧凑格式并接入 journal，避免升级后仍长期持有百 MB 缩进文件
    try {
      const st = fs.statSync(p);
      if (raw.storageFormat !== LEDGER_SNAPSHOT_FORMAT && st.size >= LEDGER_INITIAL_COMPACT_BYTES) {
        scheduleLedgerCompaction('legacy-large-snapshot');
      }
    } catch {}
  }
  return ledger;
}

function savePricingLedger(ledger, overridePathOrDir) {
  if (ledger && ledger.__corrupted) {
    return { ok: false, error: '原账本数据已损坏且未从备份恢复，已阻止以空数据覆盖原有历史' };
  }
  const p = getPricingLedgerPath(overridePathOrDir);
  const res = safeWriteJsonSync(p, ledger, {
    validate: (data) => data && typeof data === 'object' && typeof data.calls === 'object'
  });
  if (res.ok) {
    if (!overridePathOrDir) cachedLedger = ledger;
  }
  return res;
}

function createRecordResult(ok, changed, error, phase) {
  return {
    ok: !!ok,
    changed: !!changed,
    error: error || undefined,
    phase: phase || undefined,
    valueOf() { return this.changed; }
  };
}

function hasSpeedMetrics(rec) {
  if (!rec || typeof rec !== 'object') return false;
  return rec.durationSec != null || rec.tps != null || rec.ttftSec != null || rec.streamingSec != null;
}

function getCallSortTimestamp(rec) {
  if (!rec) return 0;
  if (rec.created_at) {
    const t = Date.parse(rec.created_at);
    if (Number.isFinite(t) && t > 0) return t;
  }
  if (Number.isFinite(Number(rec.timestamp)) && Number(rec.timestamp) > 0) return Number(rec.timestamp);
  if (rec.date) {
    const t = Date.parse(rec.date);
    if (Number.isFinite(t) && t > 0) return t;
  }
  return Number(rec.updatedAt) || 0;
}

/**
 * 每个准确模型 ID 最多保留最近 200 条速度样本；超出的只清除速度字段，计费与 token 数据保留不动
 */
function pruneExcessSpeedSamples(draftCalls, limit = MAX_SPEED_SAMPLES_PER_MODEL || 200, dirtyIds = null) {
  if (!draftCalls || typeof draftCalls !== 'object') return false;
  const byModel = new Map();
  for (const [callId, rec] of Object.entries(draftCalls)) {
    if (!rec || !hasSpeedMetrics(rec)) continue;
    const exactId = String(rec.modelExactId || resolveStableModelId(rec) || rec.model || '').trim().toLowerCase();
    if (!exactId) continue;
    if (!byModel.has(exactId)) byModel.set(exactId, []);
    byModel.get(exactId).push({ callId, ts: getCallSortTimestamp(rec) });
  }
  let pruned = false;
  for (const entries of byModel.values()) {
    if (entries.length <= limit) continue;
    entries.sort((a, b) => b.ts - a.ts);
    for (let i = limit; i < entries.length; i++) {
      const rec = draftCalls[entries[i].callId];
      if (!rec) continue;
      const copy = { ...rec };
      delete copy.ttftSec;
      delete copy.streamingSec;
      delete copy.durationSec;
      delete copy.tps;
      delete copy.origin;
      draftCalls[entries[i].callId] = copy;
      if (dirtyIds instanceof Set) dirtyIds.add(entries[i].callId);
      pruned = true;
    }
  }
  return pruned;
}

function recordModelCalls(newCalls = [], options = {}) {
  if (!Array.isArray(newCalls) || !newCalls.length) return createRecordResult(true, false);
  const optsObj = typeof options === 'string' ? { agDir: options } : (options || {});
  const targetDir = optsObj.ledgerPath || optsObj.agDir;
  const ledger = loadPricingLedger(targetDir);

  if (ledger.__corrupted) {
    return createRecordResult(false, false, `账本已损坏，阻止空覆盖 (${ledger.__corruptedPath})`, 'corrupted_guard');
  }

  const fallbackEmail = normalizeEmailKey(
    optsObj.accountEmail ||
    (!targetDir ? (cachedHostUserStatus?.email || cachedTokenHistory?.planStatus?.email || '') : '')
  );

  // 使用独立副本避免在写入磁盘失败前原地修改共享缓存
  const draftCalls = { ...(ledger.calls || {}) };
  const dirtyIds = new Set();
  let changed = false;
  let hasFinalUpdate = false;
  // 全局生产账本只保留最近 LEDGER_RETENTION_DAYS 天的逐请求明细；
  // 显式 agDir（测试/离线/定向目录）不做时间闸门，保持历史契约。
  const retentionCutoffMs = targetDir
    ? 0
    : Date.now() - LEDGER_RETENTION_DAYS * 86400000;

  for (const call of newCalls) {
    if (!call || !call.callId) continue;
    // 默认阻止测试样例和合成调用污染生产账本
    if (!optsObj.allowSynthetic && isSyntheticCall(call.callId, call)) continue;
    // 旧 transcript 重解析/缓存淘汰回灌时，超过保留窗口的历史调用不再进入热账本
    if (retentionCutoffMs > 0) {
      const incomingTs = getCallSortTimestamp(call);
      if (incomingTs > 0 && incomingTs < retentionCutoffMs) continue;
    }

    const callRemoteHostId = call.remoteHostId || optsObj.remoteHostId || undefined;
    const callRemoteLabel = call.remoteLabel || optsObj.remoteLabel || undefined;
    const remoteFallbackEmail = callRemoteHostId
      ? normalizeEmailKey(
          optsObj.accountEmail ||
          (!targetDir ? getCachedRemoteHostEmail(callRemoteHostId) : '')
        )
      : '';
    const incomingEmail = callRemoteHostId
      ? normalizeEmailKey(call.accountEmail || call.email || remoteFallbackEmail)
      : normalizeEmailKey(call.accountEmail || call.email || fallbackEmail);

    const existing = draftCalls[call.callId];
    if (!existing) {
      const nextRec = {
        ...call,
        updatedAt: Date.now()
      };
      if (callRemoteHostId) {
        nextRec.remoteHostId = callRemoteHostId;
        if (callRemoteLabel) nextRec.remoteLabel = String(callRemoteLabel);
        if (!nextRec.source || nextRec.source === 'desktop') nextRec.source = 'ssh';
      }
      if (incomingEmail) nextRec.accountEmail = incomingEmail;
      draftCalls[call.callId] = nextRec;
      dirtyIds.add(call.callId);
      changed = true;
      if (call.status !== 'streaming') hasFinalUpdate = true;
      continue;
    }

    // 幂等入账与数据校准：记录新调用；当存在更完整、最终用量或补齐实测速度数据时更新校准
    const stateProgressed = existing.status === 'streaming' && call.status === 'final';
    const usageProgressed = (call.outputTokens || 0) > (existing.outputTokens || 0) || (call.totalTokens || 0) > (existing.totalTokens || 0);
    const speedProgressed = !hasSpeedMetrics(existing) && hasSpeedMetrics(call) && isValidSpeedSample(call);
    const modelExactProgressed = !existing.modelExactId && Boolean(call.modelExactId);
    const accountEmailProgressed = !existing.accountEmail && Boolean(incomingEmail);
    const backfillCleared = Boolean(existing.isHydratedBackfill) && !call.isHydratedBackfill;
    const isStaleRollback = (existing.status === 'final' && call.status !== 'final') ||
      (existing.status === 'final' && (call.outputTokens || 0) < (existing.outputTokens || 0));

    if (!isStaleRollback && (stateProgressed || usageProgressed || speedProgressed || modelExactProgressed || accountEmailProgressed || backfillCleared)) {
      const preservedEmail = existing.accountEmail || incomingEmail || undefined;
      const preservedRemote = existing.remoteHostId || callRemoteHostId;
      const preservedRemoteLabel = existing.remoteLabel || callRemoteLabel;
      const existingCreatedMs = existing.created_at ? Date.parse(existing.created_at) : NaN;
      const existingTs = Number.isFinite(Number(existing.timestamp)) && Number(existing.timestamp) > 0 ? Number(existing.timestamp) : null;
      const incomingCreatedMs = call.created_at ? Date.parse(call.created_at) : NaN;
      const incomingTs = Number.isFinite(Number(call.timestamp)) && Number(call.timestamp) > 0 ? Number(call.timestamp) : null;
      const preservedTimestamp =
        (Number.isFinite(existingCreatedMs) && existingCreatedMs > 0 ? existingCreatedMs : null) ||
        existingTs ||
        (Number.isFinite(incomingCreatedMs) && incomingCreatedMs > 0 ? incomingCreatedMs : null) ||
        incomingTs ||
        undefined;
      const mergedRec = {
        ...existing,
        ...call,
        created_at: existing.created_at || call.created_at,
        date: existing.date || call.date,
        timestamp: preservedTimestamp,
        updatedAt: Date.now()
      };
      if (!existing.isHydratedBackfill || !call.isHydratedBackfill) {
        delete mergedRec.isHydratedBackfill;
      }
      if (preservedEmail) mergedRec.accountEmail = preservedEmail;
      if (preservedRemote) {
        mergedRec.remoteHostId = preservedRemote;
        if (preservedRemoteLabel) mergedRec.remoteLabel = String(preservedRemoteLabel);
        if (!mergedRec.source || mergedRec.source === 'desktop') mergedRec.source = 'ssh';
      }
      draftCalls[call.callId] = mergedRec;
      dirtyIds.add(call.callId);
      changed = true;
      if (stateProgressed || call.status !== 'streaming') hasFinalUpdate = true;
    }
  }

  if (pruneExcessSpeedSamples(draftCalls, MAX_SPEED_SAMPLES_PER_MODEL || 200, dirtyIds)) {
    changed = true;
  }

  if (!changed) {
    return createRecordResult(true, false);
  }

  const draftLedger = {
    ...ledger,
    calls: draftCalls,
    updatedAt: new Date().toISOString()
  };

  // 显式目录（测试 / 离线 / 定向）保持同步全量快照契约，不引入 journal 状态
  if (targetDir) {
    const saveRes = savePricingLedger(draftLedger, targetDir);
    if (!saveRes.ok) {
      return createRecordResult(false, false, saveRes.error || '保存账本落盘失败', saveRes.phase);
    }
    return createRecordResult(true, true);
  }

  // 全局生产账本：内存视图立即更新，持久化只追加本次变更记录到 journal，
  // 彻底避免每条调用都全量 stringify + 重写整个大账本。
  cachedLedger = draftLedger;
  cachedTokenHistoryAt = 0;
  for (const id of dirtyIds) {
    const rec = draftCalls[id];
    if (rec) pendingJournalEntries.set(id, rec);
  }

  const canDebounce =
    options.immediate !== true &&
    !hasFinalUpdate &&
    Date.now() - lastLedgerFlushAt < STREAMING_LEDGER_MAX_DELAY_MS;
  if (canDebounce) {
    if (!pendingLedgerFlushTimer) {
      pendingLedgerFlushTimer = setTimeout(() => {
        pendingLedgerFlushTimer = null;
        flushPricingLedger();
      }, STREAMING_LEDGER_DEBOUNCE_MS);
      if (typeof pendingLedgerFlushTimer.unref === 'function') {
        pendingLedgerFlushTimer.unref();
      }
    }
    return createRecordResult(true, true);
  }

  if (pendingLedgerFlushTimer) {
    clearTimeout(pendingLedgerFlushTimer);
    pendingLedgerFlushTimer = null;
  }
  const flushRes = flushPricingLedger();
  if (!flushRes.ok) {
    return createRecordResult(false, false, flushRes.error || '账本追加落盘失败', flushRes.phase);
  }
  lastLedgerFlushAt = Date.now();

  return createRecordResult(true, true);
}

// ============================================================================
// 用户自定义订阅配置与插件栏偏好持久化（按账号隔离 + default 回退 + 损坏自愈）
// ============================================================================
function getCustomPlanPath(overridePathOrDir) {
  if (overridePathOrDir) {
    if (overridePathOrDir.endsWith('.json')) return overridePathOrDir;
    return path.join(overridePathOrDir, 'custom_plan_v1.json');
  }
  if (process.env.AG_DIR) {
    return path.join(process.env.AG_DIR, 'custom_plan_v1.json');
  }
  const home = process.env.USERPROFILE || os.homedir();
  return path.join(home, '.gemini', 'antigravity', 'custom_plan_v1.json');
}

function sanitizeAccountPlanEntry(entry, accountKey = 'default') {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
  const out = { ...entry };
  out.account = String(entry.account || accountKey || 'default').trim().toLowerCase();
  if (typeof out.customNote === 'string') {
    out.customNote = out.customNote.trim();
  }
  return out;
}

function loadCustomPlanSettings(overridePathOrDir) {
  const p = getCustomPlanPath(overridePathOrDir);
  const def = {
    version: '1.1.0',
    updatedAt: '',
    lastAccount: 'default',
    accounts: {},
    uiPreferences: {}
  };
  try {
    if (!fs.existsSync(p)) return def;
    const content = fs.readFileSync(p, 'utf8');
    if (!content.trim()) return def;
    let raw;
    try {
      raw = JSON.parse(content);
    } catch (parseErr) {
      // 配置文件损坏时自动隔离备份并恢复默认结构，防止崩溃
      try {
        const bakCorrupt = p.replace(/\.json$/i, '') + '.corrupt.bak.json';
        fs.copyFileSync(p, bakCorrupt);
      } catch {}
      return { ...def, recoveredFromCorruption: true };
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { ...def, recoveredFromCorruption: true };
    }

    const accounts = {};
    // 兼容旧版直接平铺在顶层的配置结构
    if (!raw.accounts && (raw.region || raw.subscriptionRegion || raw.country || raw.currency || raw.actualPricePaid !== undefined)) {
      const legacyEntry = sanitizeAccountPlanEntry(raw, raw.email || raw.account || 'default');
      if (legacyEntry) {
        accounts[legacyEntry.account] = legacyEntry;
        accounts['default'] = { ...legacyEntry, account: 'default' };
      }
    } else if (raw.accounts && typeof raw.accounts === 'object' && !Array.isArray(raw.accounts)) {
      for (const [k, v] of Object.entries(raw.accounts)) {
        const cleanKey = String(k).trim().toLowerCase();
        const sanitized = sanitizeAccountPlanEntry(v, cleanKey);
        if (sanitized) accounts[cleanKey] = sanitized;
      }
    }

    const uiPreferences = (raw.uiPreferences && typeof raw.uiPreferences === 'object' && !Array.isArray(raw.uiPreferences))
      ? { ...raw.uiPreferences }
      : {};

    return {
      version: raw.version || '1.1.0',
      updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : '',
      lastAccount: typeof raw.lastAccount === 'string' ? raw.lastAccount : 'default',
      accounts,
      uiPreferences
    };
  } catch {
    return def;
  }
}

function saveCustomPlanSettingsDetailed(settings, overridePathOrDir) {
  const p = getCustomPlanPath(overridePathOrDir);
  const res = safeWriteJsonSync(p, settings, {
    validate: (data) => data && typeof data === 'object' && !Array.isArray(data)
  });
  if (!res.ok) {
    return { ok: false, error: res.error || '写入配置文件失败', phase: res.phase, path: p };
  }
  return { ok: true, path: p };
}

function saveCustomPlanSettings(settings, overridePathOrDir) {
  return saveCustomPlanSettingsDetailed(settings, overridePathOrDir).ok;
}

function setCustomPlanForAccount(accountKey, customData = {}, overridePathOrDir) {
  if (!accountKey) return false;
  const settings = loadCustomPlanSettings(overridePathOrDir);
  const key = String(accountKey).trim().toLowerCase();
  const merged = sanitizeAccountPlanEntry({
    ...(settings.accounts[key] || {}),
    ...customData,
    account: key,
    updatedAt: new Date().toISOString()
  }, key);
  if (!merged) return false;
  settings.accounts[key] = merged;
  // 同步 default 槽位与最近活跃账号，供启动早期尚未取得邮箱时读取
  settings.accounts['default'] = {
    ...(settings.accounts['default'] || {}),
    ...merged,
    account: 'default'
  };
  if (key !== 'default') settings.lastAccount = key;
  settings.updatedAt = new Date().toISOString();
  return saveCustomPlanSettings(settings, overridePathOrDir);
}

function clearCustomPlanForAccount(accountKey, overridePathOrDir) {
  if (!accountKey) return false;
  const settings = loadCustomPlanSettings(overridePathOrDir);
  const key = String(accountKey).trim().toLowerCase();
  delete settings.accounts[key];
  delete settings.accounts['default'];
  settings.updatedAt = new Date().toISOString();
  return saveCustomPlanSettings(settings, overridePathOrDir);
}

function resolveAccountCustomPlan(customSettingsAll, currentAccountKey) {
  if (!customSettingsAll || !customSettingsAll.accounts) return null;
  const accMap = customSettingsAll.accounts;
  if (currentAccountKey) {
    const k = String(currentAccountKey).trim().toLowerCase();
    if (accMap[k]) return accMap[k];
    // 账号隔离：明确指定了账号（非 default），但在配置中不存在该账号记录时，绝不回退到 default 或 lastAccount
    if (k !== 'default') return null;
  }
  // 仅在未指定账号（启动早期）或明确是 default 时，才允许检查 lastAccount 或 default
  if (!currentAccountKey || currentAccountKey === 'default') {
    if (customSettingsAll.lastAccount && accMap[customSettingsAll.lastAccount]) {
      return accMap[customSettingsAll.lastAccount];
    }
    if (accMap['default']) return accMap['default'];
  }
  return null;
}

function getPluginSettings(options = {}) {
  const targetDir = typeof options === 'string' ? options : options?.agDir;
  const settings = loadCustomPlanSettings(targetDir);
  const email = options?.email || cachedTokenHistory?.planStatus?.email || null;
  const customPlan = resolveAccountCustomPlan(settings, email);
  const uiPrefs = settings.uiPreferences || {};
  return {
    ok: true,
    customPlan,
    uiPreferences: uiPrefs,
    savedHeatView: uiPrefs.savedHeatView,
    panelLanguage: uiPrefs.panelLanguage || 'zh-CN',
    accounts: settings.accounts || {},
    updatedAt: settings.updatedAt || '',
    recoveredFromCorruption: Boolean(settings.recoveredFromCorruption)
  };
}

function savePluginSettings(payload = {}, options = {}) {
  if (!payload || typeof payload !== 'object') {
    return { ok: false, error: '无效的设置参数' };
  }
  const targetDir = typeof options === 'string' ? options : (options?.targetDir || options?.agDir || payload?.targetDir || payload?.agDir);
  const settings = loadCustomPlanSettings(targetDir);
  const rawKey = payload.account || payload.email || cachedTokenHistory?.planStatus?.email || settings.lastAccount || 'default';
  const key = String(rawKey).trim().toLowerCase() || 'default';

  if (payload.clearPlan === true) {
    delete settings.accounts[key];
    if (key === 'default' || settings.lastAccount === key) {
      delete settings.accounts['default'];
      settings.lastAccount = 'default';
    }
  } else if (payload.customPlan && typeof payload.customPlan === 'object') {
    // 账号隔离约束：新账号独立初始化，禁止从默认配置继承以避免跨账号数据污染
    const prev = settings.accounts[key] || {};
    const inputPlan = payload.customPlan;
    const mergedRaw = {
      ...prev,
      ...inputPlan,
      account: key,
      updatedAt: new Date().toISOString()
    };

    // 兼容层双向同步：若更新了兼容字段（如 currency），同步更新规范字段，防止被 prev 中的旧规范字段覆盖
    if (inputPlan.currency && !inputPlan.subscriptionCurrency) {
      mergedRaw.subscriptionCurrency = inputPlan.currency;
    }
    if (inputPlan.subscriptionCurrency && !inputPlan.currency) {
      mergedRaw.currency = inputPlan.subscriptionCurrency;
    }
    if (inputPlan.country && !inputPlan.accountRegion) {
      mergedRaw.accountRegion = inputPlan.country;
    }
    if (inputPlan.accountRegion && !inputPlan.country) {
      mergedRaw.country = inputPlan.accountRegion;
    }
    if (inputPlan.subscriptionRegion && !inputPlan.subscriptionCountry) {
      mergedRaw.subscriptionCountry = inputPlan.subscriptionRegion;
    }
    if (inputPlan.subscriptionCountry && !inputPlan.subscriptionRegion) {
      mergedRaw.subscriptionRegion = inputPlan.subscriptionCountry;
      mergedRaw.region = inputPlan.subscriptionCountry;
    }

    // 传入 null 或空字符串时，从合并对象中删除对应字段
    if (inputPlan.country === null || inputPlan.country === '' || inputPlan.accountRegion === null || inputPlan.accountRegion === '') {
      delete mergedRaw.country;
      delete mergedRaw.accountRegion;
    }
    if (inputPlan.subscriptionRegion === null || inputPlan.subscriptionRegion === '' || inputPlan.subscriptionCountry === null || inputPlan.subscriptionCountry === '' || inputPlan.region === null || inputPlan.region === '') {
      delete mergedRaw.subscriptionRegion;
      delete mergedRaw.subscriptionCountry;
      delete mergedRaw.region;
    }
    if (inputPlan.currency === null || inputPlan.currency === '' || inputPlan.subscriptionCurrency === null || inputPlan.subscriptionCurrency === '') {
      delete mergedRaw.currency;
      delete mergedRaw.subscriptionCurrency;
      delete mergedRaw.currencySymbol;
    }

    const sanitized = sanitizeAccountPlanEntry(mergedRaw, key);
    if (!sanitized) {
      return { ok: false, error: '订阅设置格式无效' };
    }
    settings.accounts[key] = sanitized;
    if (key === 'default') {
      settings.accounts['default'] = { ...sanitized, account: 'default' };
    } else {
      settings.lastAccount = key;
      settings.accounts['default'] = { ...sanitized, account: 'default' };
    }
  }

  const topLevelUiPrefs = {};
  if (typeof payload.savedHeatView === 'string' && payload.savedHeatView) {
    topLevelUiPrefs.savedHeatView = payload.savedHeatView;
  }
  const validPanelLanguages = new Set(['zh-CN', 'zh-TW', 'en']);
  if (typeof payload.panelLanguage === 'string' && validPanelLanguages.has(payload.panelLanguage)) {
    topLevelUiPrefs.panelLanguage = payload.panelLanguage;
  }
  const incomingUiPrefs = (payload.uiPreferences && typeof payload.uiPreferences === 'object' && !Array.isArray(payload.uiPreferences))
    ? { ...payload.uiPreferences, ...topLevelUiPrefs }
    : (Object.keys(topLevelUiPrefs).length > 0 ? topLevelUiPrefs : null);

  if (incomingUiPrefs) {
    if (incomingUiPrefs.panelLanguage !== undefined && !validPanelLanguages.has(incomingUiPrefs.panelLanguage)) {
      delete incomingUiPrefs.panelLanguage;
    }
    const nextUi = {
      ...(settings.uiPreferences || {}),
      ...incomingUiPrefs,
      updatedAt: new Date().toISOString()
    };
    if (nextUi.restartVerification === null) {
      delete nextUi.restartVerification;
    }
    settings.uiPreferences = nextUi;
  }

  delete settings.recoveredFromCorruption;
  settings.updatedAt = new Date().toISOString();
  const writeRes = saveCustomPlanSettingsDetailed(settings, targetDir);
  if (!writeRes.ok) {
    return { ok: false, error: writeRes.error || '配置落盘失败' };
  }

  const activeCustom = resolveAccountCustomPlan(settings, key === 'default' ? null : key);
  const baseLive = cachedTokenHistory?.rawPlanStatus || cachedTokenHistory?.planStatus || null;
  const effectivePlanStatus = resolveEffectivePlanStatus(baseLive, activeCustom, {
    cachedLivePlan: baseLive,
    currentEmail: key === 'default' ? (baseLive?.email || null) : key
  });

  // 同步更新内存缓存与 v2 归档中的 planStatus，确保刷新或重启即刻一致
  if (!targetDir && cachedTokenHistory) {
    cachedTokenHistory.planStatus = effectivePlanStatus;
    cachedTokenHistory.customPlanSettings = activeCustom;
    cachedTokenHistory.uiPreferences = settings.uiPreferences;
  }
  let archiveSyncWarning = null;
  let archiveSynced = false;
  try {
    const home = process.env.USERPROFILE || os.homedir();
    const agDir = targetDir && !targetDir.endsWith('.json') ? targetDir : (process.env.AG_DIR || path.join(home, '.gemini', 'antigravity'));
    const archivePathV2 = path.join(agDir, 'token_usage_archive_v2.json');
    if (fs.existsSync(archivePathV2)) {
      const readRes = safeReadJsonSync(archivePathV2, null);
      if (readRes.ok && readRes.data && typeof readRes.data === 'object') {
        const v2Raw = { ...readRes.data };
        v2Raw.planStatus = effectivePlanStatus;
        v2Raw.customPlanSettings = activeCustom;
        const writeArch = safeWriteJsonSync(archivePathV2, v2Raw);
        if (!writeArch.ok) {
          archiveSyncWarning = writeArch.error || '写入 v2 归档文件失败';
        } else {
          archiveSynced = true;
        }
      } else if (readRes.corrupted) {
        archiveSyncWarning = 'v2 归档文件内容已损坏，已阻止回写覆盖以保护原始数据';
      }
    }
  } catch (err) {
    archiveSyncWarning = err?.message || '同步派生归档时发生未知异常';
  }

  return {
    ok: true,
    partial: archiveSyncWarning !== null,
    warning: archiveSyncWarning ? `主配置已保存，但派生归档同步失败: ${archiveSyncWarning}` : undefined,
    archiveSynced,
    path: writeRes.path,
    savedAt: settings.updatedAt,
    customPlan: activeCustom,
    planStatus: effectivePlanStatus,
    uiPreferences: settings.uiPreferences
  };
}

let cachedHostUserStatus = null;
let cachedHostUserStatusAt = 0;
const remoteHostUserStatusCache = new Map();
const QUOTA_FORCE_REFRESH_MIN_INTERVAL_MS = 10 * 60 * 1000;
const lastQuotaForceRefreshAtByHost = new Map();
const pendingQuotaForceRefreshHosts = new Set();

function normalizeQuotaHostKey(hostKey) {
  return String(hostKey || 'local').trim() || 'local';
}

function isQuotaForceRefreshDue(hostKey = 'local', now = Date.now()) {
  const key = normalizeQuotaHostKey(hostKey);
  const lastAt = lastQuotaForceRefreshAtByHost.get(key) || 0;
  return lastAt === 0 || (now - lastAt) >= QUOTA_FORCE_REFRESH_MIN_INTERVAL_MS;
}

function markConversationTurnCompleted(hostKey = 'local', now = Date.now()) {
  const key = normalizeQuotaHostKey(hostKey);
  if (!isQuotaForceRefreshDue(key, now)) return false;
  pendingQuotaForceRefreshHosts.add(key);
  return true;
}

function scheduleQuotaBaselineRefresh(hostKey = 'local', now = Date.now()) {
  return markConversationTurnCompleted(hostKey, now);
}

function consumePendingQuotaForceRefresh(hostKey = 'local', now = Date.now()) {
  const key = normalizeQuotaHostKey(hostKey);
  if (!pendingQuotaForceRefreshHosts.has(key)) return false;
  pendingQuotaForceRefreshHosts.delete(key);
  return isQuotaForceRefreshDue(key, now);
}

function invalidateLocalAccountCaches() {
  cachedHostUserStatus = null;
  cachedHostUserStatusAt = 0;
  cachedTokenHistoryAt = 0;
  cachedLocalTokenBase = null;
  lastQuotaForceRefreshAtByHost.delete('local');
  pendingQuotaForceRefreshHosts.add('local');
}

function invalidateRemoteAccountCaches(hostId) {
  const key = normalizeQuotaHostKey(hostId || 'ssh');
  remoteHostUserStatusCache.delete(key);
  lastQuotaForceRefreshAtByHost.delete(key);
  pendingQuotaForceRefreshHosts.add(key);
}

function getCachedRemoteHostUserStatus(hostId) {
  if (!hostId) return null;
  const key = normalizeQuotaHostKey(hostId);
  return remoteHostUserStatusCache.get(key)?.data || null;
}

function getCachedRemoteHostEmail(hostId) {
  const status = getCachedRemoteHostUserStatus(hostId);
  return normalizeEmailKey(status?.email || '');
}

function pickTrimmedString(...values) {
  for (const v of values) {
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return '';
}

function parseQuotaSummaryBucket(bucket) {
  if (!bucket || typeof bucket !== 'object') return null;
  const rawRemaining =
    bucket.remainingFraction ??
    bucket.remaining_fraction ??
    bucket.remaining?.remainingFraction ??
    bucket.remaining?.remaining_fraction;
  const remainingFraction =
    rawRemaining !== undefined && rawRemaining !== null && rawRemaining !== '' && Number.isFinite(Number(rawRemaining))
      ? Number(rawRemaining)
      : null;
  return {
    bucketId: bucket.bucketId || bucket.bucket_id || null,
    displayName: pickTrimmedString(bucket.displayName, bucket.display_name),
    description: pickTrimmedString(bucket.description),
    window: pickTrimmedString(bucket.window, bucket.refreshWindowLabel, bucket.refresh_window_label),
    remainingFraction,
    resetTime: bucket.resetTime || bucket.reset_time || null,
    disabled: bucket.disabled === true
  };
}

function parseQuotaSummaryResponse(quotaRes) {
  const summary = quotaRes?.response || quotaRes;
  if (!summary || typeof summary !== 'object') return null;
  if (Array.isArray(summary.groups)) {
    return summary.groups
      .filter(group => group && typeof group === 'object')
      .map(group => ({
        displayName: pickTrimmedString(group.displayName, group.display_name),
        description: pickTrimmedString(group.description),
        buckets: Array.isArray(group.buckets)
          ? group.buckets.map(parseQuotaSummaryBucket).filter(Boolean)
          : []
      }));
  }
  if (Array.isArray(summary.buckets)) {
    const grouped = new Map();
    for (const rawBucket of summary.buckets) {
      const bucket = parseQuotaSummaryBucket(rawBucket);
      if (!bucket) continue;
      const key = bucket.displayName || bucket.bucketId || 'default';
      if (!grouped.has(key)) {
        grouped.set(key, { displayName: bucket.displayName || key, description: bucket.description || '', buckets: [] });
      }
      grouped.get(key).buckets.push(bucket);
    }
    return Array.from(grouped.values());
  }
  return null;
}

async function fetchLiveUserStatus(request, prevStatus = null, options = {}) {
  const forceRefreshQuota = options?.forceRefreshQuota === true;
  const [res, availRes, quotaRes] = await Promise.all([
    request('GetUserStatus', {}),
    request('GetAvailableModels', { forceRefresh: false }).catch(() => null),
    request('RetrieveUserQuotaSummary', { request: {}, forceRefresh: forceRefreshQuota }).catch(() => null)
  ]);
  const parsed = parseUserPlanStatus(res);
  const configs = res?.userStatus?.cascadeModelConfigData?.clientModelConfigs || [];
  const availMap = availRes ? parseAvailableModelsResponse(availRes) : {};
  if (Object.keys(availMap).length) parsed.availableModelDetails = availMap;
  if (configs.length) parsed.cascadeModelConfigs = mergeModelCapabilitiesIntoConfigs(configs, availMap);
  const quotaGroups = parseQuotaSummaryResponse(quotaRes);
  if (Array.isArray(quotaGroups)) {
    parsed.modelQuotaGroups = quotaGroups;
  } else if (
    Array.isArray(prevStatus?.modelQuotaGroups) &&
    (!parsed.email || !prevStatus.email || parsed.email === prevStatus.email)
  ) {
    parsed.modelQuotaGroups = prevStatus.modelQuotaGroups;
  }
  return parsed;
}

async function fetchUserStatusFromHost(options = {}) {
  const now = typeof options?.now === 'number' ? options.now : Date.now();
  if (options && options.userStatus !== undefined) {
    if (!options.userStatus) return null;
    const parsed = parseUserPlanStatus(options.userStatus);
    const configs = options.userStatus?.userStatus?.cascadeModelConfigData?.clientModelConfigs || options.userStatus?.cascadeModelConfigData?.clientModelConfigs || [];
    const availMap = options.availableModels ? parseAvailableModelsResponse(options.availableModels) : {};
    const quotaGroups = options.quotaSummary ? parseQuotaSummaryResponse(options.quotaSummary) : null;
    if (parsed) {
      if (Object.keys(availMap).length) parsed.availableModelDetails = availMap;
      if (configs.length) parsed.cascadeModelConfigs = mergeModelCapabilitiesIntoConfigs(configs, availMap);
      if (Array.isArray(quotaGroups)) parsed.modelQuotaGroups = quotaGroups;
    }
    return parsed;
  }
  if (typeof options.requestFn === 'function') {
    const cacheKey = normalizeQuotaHostKey(options.remoteHostId || 'ssh');
    const cached = remoteHostUserStatusCache.get(cacheKey);
    const shouldForceQuota = consumePendingQuotaForceRefresh(cacheKey, now);
    if (!options.force && !shouldForceQuota && cached && now - cached.at < 60000) {
      return cached.data;
    }
    try {
      const parsed = await fetchLiveUserStatus(options.requestFn, cached?.data || null, { forceRefreshQuota: shouldForceQuota });
      if (shouldForceQuota) {
        setBoundedMap(lastQuotaForceRefreshAtByHost, cacheKey, now, MAX_REMOTE_HOST_STATUS_CACHE);
      }
      if (parsed && (parsed.email || parsed.status === 'identified')) {
        setBoundedMap(remoteHostUserStatusCache, cacheKey, { data: parsed, at: now }, MAX_REMOTE_HOST_STATUS_CACHE);
      } else {
        remoteHostUserStatusCache.delete(cacheKey);
      }
      return parsed;
    } catch {
      return cached?.data || null;
    }
  }
  const shouldForceQuota = !options.agDir && consumePendingQuotaForceRefresh('local', now);
  if (!options.agDir && !options.force && !shouldForceQuota && cachedHostUserStatus && now - cachedHostUserStatusAt < 60000) {
    return cachedHostUserStatus;
  }
  try {
    const { connect } = require('./local-api');
    const api = await connect();
    const parsed = await fetchLiveUserStatus(api.call, !options.agDir ? cachedHostUserStatus : null, { forceRefreshQuota: shouldForceQuota });
    if (shouldForceQuota && Array.isArray(parsed?.modelQuotaGroups) && parsed.modelQuotaGroups.length > 0) {
      setBoundedMap(lastQuotaForceRefreshAtByHost, 'local', now, MAX_REMOTE_HOST_STATUS_CACHE);
    }
    if (parsed && !options.agDir) {
      if (parsed.email || parsed.status === 'identified') {
        cachedHostUserStatus = parsed;
        cachedHostUserStatusAt = now;
      } else {
        cachedHostUserStatus = null;
        cachedHostUserStatusAt = 0;
      }
    }
    return parsed;
  } catch {
    return cachedHostUserStatus || null;
  }
}

const REMOTE_TOKEN_USAGE_FILE = 'remote_token_usage_v1.json';
const ISO_DATE_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;

function getRemoteTokenUsagePath(overridePathOrDir) {
  if (overridePathOrDir) {
    if (String(overridePathOrDir).endsWith('.json')) return overridePathOrDir;
    return path.join(overridePathOrDir, REMOTE_TOKEN_USAGE_FILE);
  }
  if (process.env.AG_DIR) {
    return path.join(process.env.AG_DIR, REMOTE_TOKEN_USAGE_FILE);
  }
  const home = process.env.USERPROFILE || os.homedir();
  return path.join(home, '.gemini', 'antigravity', REMOTE_TOKEN_USAGE_FILE);
}

function sanitizeDailyMap(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [k, rec] of Object.entries(raw)) {
    if (!ISO_DATE_KEY_RE.test(k) || !rec || typeof rec !== 'object') continue;
    const input = Math.max(0, Math.round(Number(rec.input) || 0));
    const output = Math.max(0, Math.round(Number(rec.output) || 0));
    const cache = Math.max(0, Math.round(Number(rec.cache) || 0));
    const total = Math.max(input + output + cache, Math.round(Number(rec.total) || 0));
    const steps = Math.max(0, Math.round(Number(rec.steps) || 0));
    if (total <= 0) continue;
    out[k] = { total, input, output, cache, steps };
  }
  return out;
}

function addDailyMapInto(target, src) {
  if (!src || typeof src !== 'object') return target;
  for (const [k, rec] of Object.entries(src)) {
    if (!ISO_DATE_KEY_RE.test(k) || !rec || typeof rec !== 'object') continue;
    const total = Math.max(0, Math.round(Number(rec.total) || 0));
    const input = Math.max(0, Math.round(Number(rec.input) || 0));
    const output = Math.max(0, Math.round(Number(rec.output) || 0));
    const cache = Math.max(0, Math.round(Number(rec.cache) || 0));
    const steps = Math.max(0, Math.round(Number(rec.steps) || 0));
    if (total <= 0 && input <= 0 && output <= 0 && cache <= 0) continue;
    if (!target[k]) {
      target[k] = { total: 0, input: 0, output: 0, cache: 0, steps: 0 };
    }
    target[k].total += total;
    target[k].input += input;
    target[k].output += output;
    target[k].cache += cache;
    target[k].steps += steps;
  }
  return target;
}

function loadRemoteTokenUsageStore(overridePathOrDir) {
  const p = getRemoteTokenUsagePath(overridePathOrDir);
  const bakPath = p.replace(/\.json$/i, '') + '.bak.json';
  const def = { version: '1.0.0', updatedAt: '', hosts: {} };
  const readRes = safeReadJsonSync(p, null, {
    backupPath: bakPath,
    quarantineCorrupt: false,
    validate: (data) => data && typeof data === 'object' && data.hosts && typeof data.hosts === 'object' && !Array.isArray(data.hosts),
  });
  if (!readRes.exists) {
    return def;
  }
  if (readRes.corrupted && !readRes.recoveredFromBackup) {
    // 文件存在但损坏且无备份可恢复，绝不能当作正常空数据覆盖
    return {
      version: '1.0.0',
      updatedAt: '',
      hosts: {},
      __corrupted: true,
      __corruptedPath: p,
      __error: readRes.error,
    };
  }
  const raw = readRes.data && typeof readRes.data === 'object' ? readRes.data : def;
  const hosts = raw.hosts && typeof raw.hosts === 'object' && !Array.isArray(raw.hosts) ? raw.hosts : {};
  if (!readRes.corrupted && fs.existsSync(p)) {
    try {
      if (!fs.existsSync(bakPath) || Math.random() < 0.1) {
        fs.copyFileSync(p, bakPath);
      }
    } catch {}
  }
  return {
    version: raw.version || '1.0.0',
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : '',
    hosts,
  };
}

function saveRemoteTokenUsageStore(store, overridePathOrDir) {
  if (store?.__corrupted) {
    return {
      ok: false,
      code: 'STORE_CORRUPTED',
      error: `远端用量缓存文件已损坏且无可用备份，已中止写入以防覆盖: ${store.__corruptedPath || ''}`.trim(),
    };
  }
  const p = getRemoteTokenUsagePath(overridePathOrDir);
  const bakPath = p.replace(/\.json$/i, '') + '.bak.json';
  const payload = {
    version: '1.0.0',
    updatedAt: new Date().toISOString(),
    hosts: store?.hosts && typeof store.hosts === 'object' ? store.hosts : {},
  };
  const res = safeWriteJsonSync(p, payload, {
    validate: (d) => d && typeof d === 'object' && d.hosts && typeof d.hosts === 'object' && !Array.isArray(d.hosts),
  });
  if (res.ok) {
    try {
      if (!fs.existsSync(bakPath) || Math.random() < 0.25) {
        fs.copyFileSync(p, bakPath);
      }
    } catch {}
  }
  return res;
}

function mergeRemoteStoreIntoHistoryPayload(basePayload, store, localBase) {
  const now = new Date();
  const todayKey = formatLocalDateKey(now);
  const monthPrefix = todayKey.slice(0, 7);
  const yearPrefix = todayKey.slice(0, 4);
  const resolvedAgDir = localBase?.agDir;
  const localInstallId = resolvedAgDir ? readLocalInstallationId(resolvedAgDir) : null;
  const ledgerCalls = Array.isArray(localBase?.ledgerCalls)
    ? localBase.ledgerCalls
    : Object.values(loadPricingLedger(localBase?.overrideAgDir ? resolvedAgDir : undefined).calls || {});
  const remoteAgg = aggregateRemoteTokenUsage(store, {
    localInstallationId: localInstallId,
    todayKey,
    ledgerCalls,
  });

  let localDailyMapAll = localBase?.localDailyMapAll || null;
  if (!localDailyMapAll) {
    localDailyMapAll = {};
    addDailyMapInto(localDailyMapAll, basePayload?.dailyMapBySource?.desktop || {});
    addDailyMapInto(localDailyMapAll, basePayload?.dailyMapBySource?.cli || {});
    addDailyMapInto(localDailyMapAll, basePayload?.dailyMapBySource?.legacyUnallocated || {});
  }
  const dailyMapAll = {};
  addDailyMapInto(dailyMapAll, localDailyMapAll);
  addDailyMapInto(dailyMapAll, remoteAgg.dailyMap);

  let earliestDate = localBase?.localEarliestDate || null;
  if (!earliestDate) {
    for (const k of Object.keys(localDailyMapAll)) {
      if (ISO_DATE_KEY_RE.test(k) && (!earliestDate || k < earliestDate)) earliestDate = k;
    }
  }
  if (remoteAgg.earliestDate && (!earliestDate || remoteAgg.earliestDate < earliestDate)) {
    earliestDate = remoteAgg.earliestDate;
  }
  if (!earliestDate) earliestDate = basePayload?.firstUseDate || todayKey;

  let grandTotalTokens = 0, totalInputTokens = 0, totalOutputTokens = 0, totalCacheTokens = 0, totalSteps = 0;
  let todayTokens = 0, monthTokens = 0, yearTokens = 0;
  let currentMonthInput = 0, currentMonthOutput = 0, currentMonthCache = 0, currentMonthSteps = 0;
  for (const [k, v] of Object.entries(dailyMapAll)) {
    if (!v) continue;
    grandTotalTokens += v.total || 0;
    totalInputTokens += v.input || 0;
    totalOutputTokens += v.output || 0;
    totalCacheTokens += v.cache || 0;
    totalSteps += v.steps || 0;
    if (k === todayKey) todayTokens += v.total || 0;
    if (k.startsWith(monthPrefix)) {
      monthTokens += v.total || 0;
      currentMonthInput += v.input || 0;
      currentMonthOutput += v.output || 0;
      currentMonthCache += v.cache || 0;
      currentMonthSteps += v.steps || 0;
    }
    if (k.startsWith(yearPrefix)) yearTokens += v.total || 0;
  }

  const prevSshConvs = Number(basePayload?.sources?.ssh?.conversationsCount) || 0;
  const localTotalConvs = Number.isFinite(localBase?.localTotalConversations)
    ? localBase.localTotalConversations
    : Math.max(0, (Number(basePayload?.summary?.totalConversations) || 0) - prevSshConvs);
  const totalConversations = localTotalConvs + (remoteAgg.conversationsCount || 0);

  return {
    ...basePayload,
    updatedAt: `${todayKey} ${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}:${String(now.getSeconds()).padStart(2, '0')}`,
    firstUseDate: earliestDate,
    sources: {
      ...(basePayload.sources || {}),
      ssh: {
        hostsCount: remoteAgg.hosts.length,
        conversationsCount: remoteAgg.conversationsCount,
        transcriptsCount: remoteAgg.transcriptsCount,
        hosts: remoteAgg.hosts,
      },
    },
    summary: {
      ...(basePayload.summary || {}),
      grandTotalTokens,
      totalInputTokens,
      totalOutputTokens,
      totalCacheTokens,
      todayTokens,
      monthTokens,
      yearTokens,
      currentMonthInput,
      currentMonthOutput,
      currentMonthCache,
      totalSteps,
      totalConversations,
      firstUseDate: earliestDate,
      activeDaysCount: Object.keys(dailyMapAll).length,
    },
    dailyMap: dailyMapAll,
    dailyMapBySource: {
      ...(basePayload.dailyMapBySource || {}),
      all: dailyMapAll,
      ssh: remoteAgg.dailyMap,
    },
    dailyMapByRemoteHost: remoteAgg.dailyMapByHost,
  };
}

function refreshCachedTokenHistoryWithRemoteStore(store, agDir) {
  if (!cachedTokenHistory || !cachedLocalTokenBase) {
    cachedTokenHistoryAt = 0;
    return false;
  }
  try {
    cachedTokenHistory = mergeRemoteStoreIntoHistoryPayload(cachedTokenHistory, store, {
      ...cachedLocalTokenBase,
      agDir: agDir || cachedLocalTokenBase.agDir,
    });
    return true;
  } catch {
    cachedTokenHistoryAt = 0;
    return false;
  }
}

function upsertRemoteHostTokenUsage(hostPayload = {}, overridePathOrDir) {
  const hostId = String(hostPayload?.hostId || '').trim();
  if (!hostId) {
    return { ok: false, error: '缺少远端主机标识' };
  }
  const store = loadRemoteTokenUsageStore(overridePathOrDir);
  if (store.__corrupted) {
    return {
      ok: false,
      code: 'STORE_CORRUPTED',
      error: `远端用量缓存文件已损坏且无可用备份，已中止写入以防覆盖: ${store.__corruptedPath || ''}`.trim(),
    };
  }
  const prev = store.hosts[hostId] && typeof store.hosts[hostId] === 'object' ? store.hosts[hostId] : null;

  const freshDesktop = sanitizeDailyMap(hostPayload?.desktop?.dailyMap || hostPayload?.dailyMapBySource?.desktop);
  const freshCli = sanitizeDailyMap(hostPayload?.cli?.dailyMap || hostPayload?.dailyMapBySource?.cli);
  const mergedDesktop = { ...sanitizeDailyMap(prev?.dailyMapBySource?.desktop), ...freshDesktop };
  const mergedCli = { ...sanitizeDailyMap(prev?.dailyMapBySource?.cli), ...freshCli };
  const combinedDaily = {};
  addDailyMapInto(combinedDaily, mergedDesktop);
  addDailyMapInto(combinedDaily, mergedCli);

  const dateCandidates = [
    prev?.firstUseDate,
    hostPayload?.firstUseDate,
    hostPayload?.desktop?.earliestDate,
    hostPayload?.cli?.earliestDate,
    ...Object.keys(combinedDaily),
  ].filter((d) => typeof d === 'string' && ISO_DATE_KEY_RE.test(d));
  dateCandidates.sort();
  const firstUseDate = dateCandidates[0] || null;

  const desktopConvs = Math.max(
    Number(prev?.desktopConversationsCount) || 0,
    Math.max(0, Math.round(Number(hostPayload?.desktop?.conversationsCount) || 0))
  );
  const desktopTr = Math.max(
    Number(prev?.desktopTranscriptsCount) || 0,
    Math.max(0, Math.round(Number(hostPayload?.desktop?.transcriptsCount) || 0))
  );
  const cliConvs = Math.max(
    Number(prev?.cliConversationsCount) || 0,
    Math.max(0, Math.round(Number(hostPayload?.cli?.conversationsCount) || 0))
  );
  const cliTr = Math.max(
    Number(prev?.cliTranscriptsCount) || 0,
    Math.max(0, Math.round(Number(hostPayload?.cli?.transcriptsCount) || 0))
  );

  const syncedAt = typeof hostPayload?.syncedAt === 'string' && hostPayload.syncedAt
    ? hostPayload.syncedAt
    : new Date().toISOString();
  const nextHosts = {
    ...store.hosts,
    [hostId]: {
      hostId,
      label: String(hostPayload?.label || prev?.label || hostId),
      hostname: typeof hostPayload?.hostname === 'string' && hostPayload.hostname.trim()
        ? hostPayload.hostname.trim()
        : (prev?.hostname || null),
      installationId: typeof hostPayload?.installationId === 'string' && hostPayload.installationId.trim()
        ? hostPayload.installationId.trim()
        : (prev?.installationId || null),
      syncedAt,
      firstUseDate,
      desktopConversationsCount: desktopConvs,
      desktopTranscriptsCount: desktopTr,
      cliConversationsCount: cliConvs,
      cliTranscriptsCount: cliTr,
      dailyMapBySource: {
        desktop: mergedDesktop,
        cli: mergedCli,
      },
      dailyMap: combinedDaily,
    },
  };

  const nextStore = { ...store, hosts: nextHosts };
  const saveRes = saveRemoteTokenUsageStore(nextStore, overridePathOrDir);
  if (saveRes.ok && !overridePathOrDir) {
    refreshCachedTokenHistoryWithRemoteStore(nextStore);
  }
  return saveRes.ok
    ? { ok: true, host: nextHosts[hostId] }
    : { ok: false, error: saveRes.error || '保存远端用量缓存失败' };
}

function readLocalInstallationId(agDir) {
  try {
    const p = path.join(agDir, 'installation_id');
    if (!fs.existsSync(p)) return null;
    const raw = fs.readFileSync(p, 'utf8').trim();
    return raw || null;
  } catch {
    return null;
  }
}

function aggregateRemoteTokenUsage(store, options = {}) {
  const rawHosts = store?.hosts && typeof store.hosts === 'object' ? Object.values(store.hosts) : [];
  const localInstallId = typeof options.localInstallationId === 'string' && options.localInstallationId.trim()
    ? options.localInstallationId.trim()
    : null;
  const todayKey = typeof options.todayKey === 'string' ? options.todayKey : formatLocalDateKey(new Date());
  const ledgerCalls = Array.isArray(options.ledgerCalls) ? options.ledgerCalls : [];

  // Deduplicate hosts pointing to the same physical remote installation_id (keep latest syncedAt),
  // and skip any host whose installation_id matches this local machine (e.g. ssh localhost / shared NFS HOME).
  const byInstallId = new Map();
  const hostsByInstallId = new Map();
  const skippedSelfHostIds = new Set();
  const withoutInstallId = [];
  for (const h of rawHosts) {
    if (!h || typeof h !== 'object' || !h.hostId) continue;
    const inst = typeof h.installationId === 'string' && h.installationId.trim() ? h.installationId.trim() : null;
    if (inst && localInstallId && inst === localInstallId) {
      skippedSelfHostIds.add(String(h.hostId));
      continue;
    }
    if (inst) {
      if (!hostsByInstallId.has(inst)) hostsByInstallId.set(inst, []);
      hostsByInstallId.get(inst).push(String(h.hostId));
      const prev = byInstallId.get(inst);
      const prevMs = prev?.syncedAt ? Date.parse(prev.syncedAt) || 0 : 0;
      const curMs = h.syncedAt ? Date.parse(h.syncedAt) || 0 : 0;
      if (!prev || curMs >= prevMs) {
        byInstallId.set(inst, h);
      }
    } else {
      withoutInstallId.push(h);
    }
  }

  const aliasToCanonicalHostId = new Map();
  for (const [inst, canonical] of byInstallId.entries()) {
    for (const hid of hostsByInstallId.get(inst) || []) {
      aliasToCanonicalHostId.set(hid, String(canonical.hostId));
    }
  }

  const effectiveHosts = [...byInstallId.values(), ...withoutInstallId];
  const hostEntriesById = new Map();
  for (const h of effectiveHosts) {
    const hostDaily = {};
    if (h.dailyMapBySource && typeof h.dailyMapBySource === 'object') {
      addDailyMapInto(hostDaily, sanitizeDailyMap(h.dailyMapBySource.desktop));
      addDailyMapInto(hostDaily, sanitizeDailyMap(h.dailyMapBySource.cli));
    } else {
      addDailyMapInto(hostDaily, sanitizeDailyMap(h.dailyMap));
    }
    const syncedAtMs = h.syncedAt ? (Date.parse(h.syncedAt) || 0) : 0;
    hostEntriesById.set(String(h.hostId), {
      host: h,
      hostDaily,
      syncedAtMs,
      extraConvs: new Set(),
      liveCallsAdded: 0,
    });
  }

  // Overlay finalized live SSH calls that are either newer than the host's last transcript sync
  // or belong to an unsynced host (e.g. non-passwordless SSH / missing python3 fallback).
  for (const call of ledgerCalls) {
    if (!call || typeof call !== 'object' || !call.remoteHostId) continue;
    if (call.isHydratedBackfill) continue;
    if (call.status && call.status !== 'final') continue;
    if (isSyntheticCall(call.callId, call)) continue;
    const rawHostId = String(call.remoteHostId).trim();
    if (!rawHostId || skippedSelfHostIds.has(rawHostId)) continue;
    const targetHostId = aliasToCanonicalHostId.get(rawHostId) || rawHostId;
    let entry = hostEntriesById.get(targetHostId);
    const callTs = getCallSortTimestamp(call);
    if (entry && entry.syncedAtMs > 0 && !(callTs > entry.syncedAtMs)) {
      continue;
    }

    const inp = Math.max(0, Math.round(Number(call.inputTokens ?? call.input_tokens ?? 0) || 0));
    const outp = Math.max(0, Math.round(Number(call.outputTokens ?? call.output_tokens ?? 0) || 0));
    const cap = Math.max(0, Math.round(Number(call.cacheReadTokens ?? call.cacheTokens ?? call.cache_read_tokens ?? 0) || 0));
    const tot = inp + outp + cap;
    if (tot <= 0) continue;

    let dateKey = null;
    if (callTs > 946684800000) {
      dateKey = formatLocalDateKey(new Date(callTs));
    } else if (typeof call.date === 'string' && ISO_DATE_KEY_RE.test(call.date.trim())) {
      dateKey = call.date.trim();
    }
    if (!dateKey) continue;

    if (!entry) {
      entry = {
        host: {
          hostId: targetHostId,
          label: String(call.remoteLabel || targetHostId),
          hostname: null,
          syncedAt: null,
          firstUseDate: dateKey,
          desktopConversationsCount: 0,
          desktopTranscriptsCount: 0,
          cliConversationsCount: 0,
          cliTranscriptsCount: 0,
          liveFallback: true,
        },
        hostDaily: {},
        syncedAtMs: 0,
        extraConvs: new Set(),
        liveCallsAdded: 0,
      };
      hostEntriesById.set(targetHostId, entry);
    }

    if (!entry.hostDaily[dateKey]) {
      entry.hostDaily[dateKey] = { total: 0, input: 0, output: 0, cache: 0, steps: 0 };
    }
    entry.hostDaily[dateKey].total += tot;
    entry.hostDaily[dateKey].input += inp;
    entry.hostDaily[dateKey].output += outp;
    entry.hostDaily[dateKey].cache += cap;
    entry.hostDaily[dateKey].steps += 1;
    entry.liveCallsAdded += 1;
    if (typeof call.cascadeId === 'string' && call.cascadeId.trim()) {
      entry.extraConvs.add(call.cascadeId.trim());
    }
    if (!entry.host.firstUseDate || dateKey < entry.host.firstUseDate) {
      entry.host.firstUseDate = dateKey;
    }
  }

  const sshDailyMap = {};
  const dailyMapByHost = {};
  const hostsMeta = [];
  let conversationsCount = 0;
  let transcriptsCount = 0;
  let earliestDate = null;

  for (const entry of hostEntriesById.values()) {
    const h = entry.host;
    const hostDaily = entry.hostDaily;
    addDailyMapInto(sshDailyMap, hostDaily);
    dailyMapByHost[h.hostId] = hostDaily;

    let hostTotal = 0;
    let hostToday = 0;
    let hostActiveDays = 0;
    for (const [k, rec] of Object.entries(hostDaily)) {
      if (rec.total > 0) {
        hostActiveDays++;
        hostTotal += rec.total;
        if (k === todayKey) hostToday += rec.total;
        if (!earliestDate || k < earliestDate) earliestDate = k;
      }
    }
    if (h.firstUseDate && ISO_DATE_KEY_RE.test(h.firstUseDate)) {
      if (!earliestDate || h.firstUseDate < earliestDate) earliestDate = h.firstUseDate;
    }

    const syncedConvs = Math.max(
      (Number(h.desktopConversationsCount) || 0) + (Number(h.cliConversationsCount) || 0),
      (Number(h.desktopTranscriptsCount) || 0) + (Number(h.cliTranscriptsCount) || 0)
    );
    const liveConvs = entry.extraConvs.size || (entry.liveCallsAdded > 0 ? 1 : 0);
    const hostConvs = entry.syncedAtMs > 0 ? Math.max(syncedConvs, liveConvs) : liveConvs;
    const hostTr = (Number(h.desktopTranscriptsCount) || 0) + (Number(h.cliTranscriptsCount) || 0);
    conversationsCount += hostConvs;
    transcriptsCount += hostTr;

    hostsMeta.push({
      hostId: h.hostId,
      label: String(h.label || h.hostId),
      hostname: h.hostname || null,
      syncedAt: h.syncedAt || null,
      conversationsCount: hostConvs,
      transcriptsCount: hostTr,
      totalTokens: hostTotal,
      todayTokens: hostToday,
      activeDaysCount: hostActiveDays,
      ...(h.liveFallback ? { liveFallback: true } : {}),
    });
  }

  hostsMeta.sort((a, b) => (Date.parse(b.syncedAt || '') || 0) - (Date.parse(a.syncedAt || '') || 0) || (b.totalTokens - a.totalTokens));

  return {
    dailyMap: sshDailyMap,
    dailyMapByHost,
    hosts: hostsMeta,
    conversationsCount,
    transcriptsCount,
    earliestDate,
  };
}

function reconcileAndBuildQuotaCycleSummary({
  agDir,
  accountEmail,
  tierName,
  liveGroups,
  liveFetchSucceeded,
  customSettingsAll,
  calls,
  now,
}) {
  try {
    const cycleNow = Number.isFinite(Number(now)) ? Number(now) : Date.now();
    const cycleStore = loadQuotaCycleStore(agDir);
    const knownSettingsAccounts = Object.keys(customSettingsAll?.accounts || {}).filter(k => k && k !== 'default');
    const knownCycleAccounts = Object.keys(cycleStore.accounts || {}).filter(Boolean);
    const multiAccountDetected = new Set([...knownSettingsAccounts, ...knownCycleAccounts]).size > 1;
    const groups = Array.isArray(liveGroups) ? liveGroups : [];
    if (liveFetchSucceeded && accountEmail && groups.length > 0) {
      const recRes = reconcileAccountQuotaCycles(cycleStore, accountEmail, groups, {
        now: cycleNow,
        multiAccountDetected,
        calls: Array.isArray(calls) ? calls : [],
      });
      if (recRes.changed) {
        saveQuotaCycleStore(cycleStore, agDir);
      }
    }
    return buildQuotaCycleSummary({
      accountEmail,
      tierName: tierName || null,
      quotaGroups: groups,
      calls: Array.isArray(calls) ? calls : [],
      store: cycleStore,
      now: cycleNow,
    });
  } catch {
    return null;
  }
}

let activeScanPromise = null;
let currentScanSequence = 0;
const TRANSCRIPT_SKIP_DIRS = new Set(['steps', 'scratch', 'media', 'artifacts', 'node_modules', '.git', '__pycache__']);
const transcriptFileCache = new Map();

function waitForRemoteTokenSyncsForTest() {
  return Promise.allSettled([...activeRemoteTokenSyncTasks.values()]);
}

function resetRemoteTokenSyncCollectorStateForTest() {
  activeRemoteTokenSyncTasks.clear();
  lastRemoteTokenSyncMetaByHost.clear();
  cachedLocalTokenBase = null;
}

async function collectTokenHistoryAsync(options = {}) {
  if (options && options.remoteUserStatusOptions && typeof options.remoteUserStatusOptions.requestFn === 'function') {
    const {
      remoteUserStatusOptions,
      remoteTokenSyncFn,
      getRemoteTokenSyncStateFn,
      onRemoteTokenSyncComplete,
      ...localOpts
    } = options;
    const home = process.env.USERPROFILE || os.homedir();
    const agDir = options.agDir || process.env.AG_DIR || path.join(home, '.gemini', 'antigravity');
    const hostId = String(remoteUserStatusOptions.remoteHostId || '').trim();
    const hostLabel = String(remoteUserStatusOptions.remoteLabel || hostId || 'SSH');

    // Stale-while-revalidate：后台异步触发远端 SSH 聚合，绝不阻塞本机额度卡片与 cascadeModelConfigs 返回
    let bgUpdatedDuringCall = false;
    if (typeof remoteTokenSyncFn === 'function' && hostId && !activeRemoteTokenSyncTasks.has(hostId)) {
      let rawSyncPromise;
      try {
        rawSyncPromise = Promise.resolve(remoteTokenSyncFn({ hostId, label: hostLabel, force: options.force === true }));
      } catch (err) {
        rawSyncPromise = Promise.reject(err);
      }
      let trackedBg = null;
      const clearTrackedBg = () => {
        if (trackedBg && activeRemoteTokenSyncTasks.get(hostId) === trackedBg) {
          activeRemoteTokenSyncTasks.delete(hostId);
        }
      };
      const recordSyncFailure = (err) => {
        const failMeta = {
          ok: false,
          syncing: false,
          skipped: false,
          hostId,
          label: hostLabel,
          syncedAt: null,
          code: 'SYNC_ERROR',
          error: err?.message || String(err),
          detail: null,
        };
        lastRemoteTokenSyncMetaByHost.set(hostId, failMeta);
        if (typeof onRemoteTokenSyncComplete === 'function') {
          try { onRemoteTokenSyncComplete(failMeta); } catch {}
        }
        return failMeta;
      };
      trackedBg = rawSyncPromise.then(
        (syncRes) => {
          try {
            if (!syncRes || syncRes.cancelled) {
              return syncRes || null;
            }
            if (syncRes.ok && syncRes.data && !syncRes.skipped) {
              const saved = upsertRemoteHostTokenUsage({
                hostId,
                label: syncRes.label || hostLabel,
                syncedAt: syncRes.syncedAt || new Date().toISOString(),
                ...syncRes.data,
              }, options.agDir ? agDir : undefined);
              if (saved.ok) bgUpdatedDuringCall = true;
              const doneMeta = saved.ok
                ? {
                    ok: true,
                    syncing: false,
                    skipped: false,
                    hostId,
                    label: syncRes.label || hostLabel,
                    syncedAt: syncRes.syncedAt || saved.host?.syncedAt || null,
                    code: null,
                    error: null,
                    detail: null,
                    updated: true,
                  }
                : {
                    ok: false,
                    syncing: false,
                    skipped: false,
                    hostId,
                    label: syncRes.label || hostLabel,
                    syncedAt: null,
                    code: saved.code || 'WRITE_FAILED',
                    error: saved.error || '保存远端用量缓存失败',
                    detail: null,
                  };
              lastRemoteTokenSyncMetaByHost.set(hostId, doneMeta);
              if (typeof onRemoteTokenSyncComplete === 'function') {
                try { onRemoteTokenSyncComplete(doneMeta); } catch {}
              }
              return doneMeta;
            }
            const meta = {
              ok: Boolean(syncRes.ok),
              syncing: false,
              skipped: Boolean(syncRes.skipped),
              hostId: syncRes.hostId || hostId,
              label: syncRes.label || hostLabel,
              syncedAt: syncRes.syncedAt || null,
              code: syncRes.code || null,
              error: syncRes.error || null,
              detail: syncRes.detail || null,
            };
            lastRemoteTokenSyncMetaByHost.set(hostId, meta);
            if (!syncRes.skipped && typeof onRemoteTokenSyncComplete === 'function') {
              try { onRemoteTokenSyncComplete(meta); } catch {}
            }
            return meta;
          } catch (err) {
            return recordSyncFailure(err);
          } finally {
            clearTrackedBg();
          }
        },
        (err) => {
          try {
            return recordSyncFailure(err);
          } finally {
            clearTrackedBg();
          }
        }
      );
      activeRemoteTokenSyncTasks.set(hostId, trackedBg);
      void trackedBg;
    }

    const statusTask = fetchUserStatusFromHost({
      ...remoteUserStatusOptions,
      force: options.force === true
    }).catch(() => null);
    const localBaseTask = collectTokenHistoryAsync({
      ...localOpts,
      skipQuotaCycleReconcile: true,
    });

    const [remoteLive, rawBase] = await Promise.all([statusTask, localBaseTask]);
    let base = rawBase;
    if (bgUpdatedDuringCall) {
      const freshStore = loadRemoteTokenUsageStore(options.agDir ? agDir : undefined);
      base = mergeRemoteStoreIntoHistoryPayload(rawBase, freshStore, {
        agDir,
        overrideAgDir: Boolean(options.agDir),
      });
      if (!options.agDir) {
        refreshCachedTokenHistoryWithRemoteStore(freshStore, agDir);
      }
    }

    let remoteSyncMeta = null;
    if (hostId && (typeof remoteTokenSyncFn === 'function' || typeof getRemoteTokenSyncStateFn === 'function')) {
      const sshState = typeof getRemoteTokenSyncStateFn === 'function'
        ? getRemoteTokenSyncStateFn(hostId)
        : null;
      const prevMeta = lastRemoteTokenSyncMetaByHost.get(hostId) || null;
      const isSyncing = Boolean(activeRemoteTokenSyncTasks.has(hostId) || sshState?.inFlight);
      if (isSyncing) {
        remoteSyncMeta = {
          ok: true,
          syncing: true,
          skipped: false,
          hostId,
          label: sshState?.label || prevMeta?.label || hostLabel,
          syncedAt: sshState?.syncedAt || prevMeta?.syncedAt || null,
          code: null,
          error: null,
          detail: null,
        };
      } else if (sshState) {
        if (sshState.lastErrorAt > sshState.lastSuccessAt) {
          remoteSyncMeta = {
            ok: false,
            syncing: false,
            skipped: false,
            hostId,
            label: sshState.label || hostLabel,
            syncedAt: sshState.syncedAt || null,
            code: sshState.lastErrorCode || 'SSH_FAILED',
            error: sshState.lastError || 'SSH 同步远端用量失败',
            detail: sshState.lastErrorDetail || null,
          };
        } else if (sshState.lastSuccessAt > 0) {
          remoteSyncMeta = {
            ok: true,
            syncing: false,
            skipped: false,
            hostId,
            label: sshState.label || hostLabel,
            syncedAt: sshState.syncedAt || null,
            code: null,
            error: null,
            detail: null,
          };
        }
      } else if (prevMeta && !prevMeta.cancelled) {
        remoteSyncMeta = { ...prevMeta, syncing: false };
      }
    }

    if (remoteLive) {
      const customSettingsAll = loadCustomPlanSettings(agDir);
      const currentAccountKey = remoteLive?.email || null;
      const currentCustom = resolveAccountCustomPlan(customSettingsAll, currentAccountKey);
      const effectivePlanStatus = resolveEffectivePlanStatus(remoteLive, currentCustom, {
        cachedLivePlan: null,
        currentEmail: currentAccountKey
      });
      const compactModelConfigs = Array.isArray(remoteLive?.cascadeModelConfigs)
        ? remoteLive.cascadeModelConfigs.map(sanitizeCascadeModelConfig).filter(Boolean)
        : [];
      const mergedCalls = Object.values(loadPricingLedger(options.agDir ? agDir : undefined).calls || {});
      const liveGroups = Array.isArray(remoteLive?.modelQuotaGroups) ? remoteLive.modelQuotaGroups : [];
      const quotaCycleSummary = reconcileAndBuildQuotaCycleSummary({
        agDir,
        accountEmail: currentAccountKey,
        tierName: effectivePlanStatus?.tierName || null,
        liveGroups,
        liveFetchSucceeded: true,
        customSettingsAll,
        calls: mergedCalls,
        now: Number.isFinite(Number(options.now)) ? Number(options.now) : Date.now(),
      });
      if (!options.agDir && currentAccountKey) {
        const normRemoteEmail = normalizeEmailKey(currentAccountKey);
        const remoteCacheEntry = remoteHostUserStatusCache.get(normalizeQuotaHostKey(hostId || 'ssh'));
        const remoteCachedAt = Number(remoteCacheEntry?.at) || 0;
        if (
          cachedHostUserStatus &&
          normalizeEmailKey(cachedHostUserStatus.email) === normRemoteEmail &&
          liveGroups.length > 0 &&
          remoteCachedAt > cachedHostUserStatusAt
        ) {
          cachedHostUserStatus = {
            ...cachedHostUserStatus,
            modelQuotaGroups: liveGroups,
          };
          cachedHostUserStatusAt = remoteCachedAt;
        }
        if (
          quotaCycleSummary &&
          cachedTokenHistory &&
          normalizeEmailKey(cachedTokenHistory.planStatus?.email) === normRemoteEmail
        ) {
          cachedTokenHistory.quotaCycleSummary = quotaCycleSummary;
        }
      }
      return {
        ...base,
        cascadeModelConfigs: compactModelConfigs,
        modelCapabilitiesById: remoteLive?.availableModelDetails || null,
        planStatus: effectivePlanStatus,
        rawPlanStatus: remoteLive,
        customPlanSettings: currentCustom,
        remoteTokenSync: remoteSyncMeta,
        quotaCycleSummary
      };
    }
    const emptyRemotePlan = parseUserPlanStatus(null);
    return {
      ...base,
      cascadeModelConfigs: [],
      modelCapabilitiesById: null,
      planStatus: emptyRemotePlan,
      rawPlanStatus: emptyRemotePlan,
      customPlanSettings: null,
      remoteTokenSync: remoteSyncMeta,
      quotaCycleSummary: buildQuotaCycleSummary({
        accountEmail: null,
        tierName: null,
        quotaGroups: [],
        calls: [],
        store: loadQuotaCycleStore(agDir),
        now: Number.isFinite(Number(options.now)) ? Number(options.now) : Date.now(),
      })
    };
  }
  const hasPendingLocalQuotaRefresh = !options.agDir && pendingQuotaForceRefreshHosts.has('local');
  if (!options.force && !hasPendingLocalQuotaRefresh && !options.agDir && cachedTokenHistory && Date.now() - cachedTokenHistoryAt < TOKEN_HISTORY_CACHE_TTL_MS) {
    return cachedTokenHistory;
  }
  if (!options.agDir && activeScanPromise) {
    return activeScanPromise;
  }

  const thisScanSeq = ++currentScanSequence;
  const runner = (async () => {
    const home = process.env.USERPROFILE || os.homedir();
  const agDir = options.agDir || process.env.AG_DIR || path.join(home, '.gemini', 'antigravity');
  const agCliDir = options.agCliDir || process.env.AG_CLI_DIR || path.join(home, '.gemini', 'antigravity-cli');

  const brainDir = path.join(agDir, 'brain');
  const convDir = path.join(agDir, 'conversations');
  const archivePathV1 = path.join(agDir, 'token_usage_archive_v1.json');
  const archivePathV2 = path.join(agDir, 'token_usage_archive_v2.json');

  // 1. 读取旧 v1 归档（基于 size+mtime 缓存，避免重复同步解析；首次迁移自动生成 .bak 备份）
  const bakPathV1 = path.join(agDir, 'token_usage_archive_v1.bak.json');
  const readV1 = readArchiveJsonCached(archivePathV1, bakPathV1);
  let legacyV1Archive = { firstUseDate: null, dailyMap: {}, maxConversations: 0 };
  if (readV1.exists) {
    if (readV1.ok && readV1.data && typeof readV1.data === 'object') {
      legacyV1Archive = readV1.data;
      if (!fs.existsSync(bakPathV1)) {
        try { fs.copyFileSync(archivePathV1, bakPathV1); } catch {}
      }
    }
  }

  // 2. 读取已有的 v2 归档
  const bakPathV2 = path.join(agDir, 'token_usage_archive_v2.bak.json');
  const readV2 = readArchiveJsonCached(archivePathV2, bakPathV2);
  let archiveV2 = {
    version: '2.0.0',
    firstUseDate: legacyV1Archive.firstUseDate || null,
    planStatus: null,
    dailyMapBySource: {
      desktop: {},
      cli: {},
      legacyUnallocated: legacyV1Archive.dailyMap || {}
    }
  };
  if (readV2.exists) {
    if (readV2.ok && readV2.data && typeof readV2.data === 'object') {
      archiveV2 = { ...archiveV2, ...readV2.data };
      if (!fs.existsSync(bakPathV2)) {
        try { fs.copyFileSync(archivePathV2, bakPathV2); } catch {}
      }
    }
  }

  let earliestDate = archiveV2.firstUseDate || legacyV1Archive.firstUseDate || null;
  const registerDate = (dateStr) => {
    if (dateStr && /^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
      if (!earliestDate || dateStr < earliestDate) earliestDate = dateStr;
    }
  };

  // 3. 扫描桌面端与 CLI 会话文件（忽略 -wal/-shm/-journal 等伴生文件）
  let desktopPbCount = 0;
  let cliPbCount = 0;
  const scanSessionDir = (dir, isCli = false) => {
    let count = 0;
    try {
      if (!fs.existsSync(dir)) return 0;
      for (const name of fs.readdirSync(dir)) {
        if (isCompanionOrTempFile(name)) continue;
        if (!name.endsWith('.pb') && !name.endsWith('.db')) continue;
        const p = path.join(dir, name);
        try {
          const st = fs.statSync(p);
          if (st.isFile()) {
            count++;
            const ts = st.birthtimeMs && st.birthtimeMs > 946684800000 ? Math.min(st.birthtimeMs, st.mtimeMs) : st.mtimeMs;
            if (ts > 946684800000) registerDate(formatLocalDateKey(new Date(ts)));
          }
        } catch {}
      }
    } catch {}
    return count;
  };

  desktopPbCount = scanSessionDir(convDir, false);
  if (fs.existsSync(path.join(agCliDir, 'conversations'))) {
    cliPbCount = scanSessionDir(path.join(agCliDir, 'conversations'), true);
  }

  // 4. 双目录遍历扫描 transcript.jsonl（跳过 steps/scratch 重型目录，软链接与环路去重）
  const visitedRealDirs = new Set();
  const transcriptJobs = [];

  const walkTranscripts = (dir, sourceName, depth = 0) => {
    if (depth > 4) return;
    try {
      if (!fs.existsSync(dir)) return;
      const normDir = path.resolve(dir);
      if (visitedRealDirs.has(normDir)) return;
      visitedRealDirs.add(normDir);

      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (TRANSCRIPT_SKIP_DIRS.has(entry.name)) continue;
        const fullPath = path.join(dir, entry.name);
        if (entry.isSymbolicLink()) {
          try {
            const realTarget = fs.realpathSync(fullPath);
            const st = fs.statSync(realTarget);
            if (st.isDirectory()) {
              if (!visitedRealDirs.has(realTarget)) {
                walkTranscripts(realTarget, sourceName, depth + 1);
              }
            } else if (entry.name === 'transcript.jsonl') {
              transcriptJobs.push({ path: realTarget, source: sourceName });
            }
          } catch {}
        } else if (entry.isDirectory()) {
          if (depth === 0) {
            const stdLogPath = path.join(fullPath, '.system_generated', 'logs', 'transcript.jsonl');
            const directLogPath = path.join(fullPath, 'transcript.jsonl');
            let matchedFast = false;
            if (fs.existsSync(stdLogPath)) {
              transcriptJobs.push({ path: stdLogPath, source: sourceName });
              matchedFast = true;
            }
            if (fs.existsSync(directLogPath)) {
              transcriptJobs.push({ path: directLogPath, source: sourceName });
              matchedFast = true;
            }
            if (matchedFast) continue;
          }
          walkTranscripts(fullPath, sourceName, depth + 1);
        } else if (entry.name === 'transcript.jsonl') {
          transcriptJobs.push({ path: fullPath, source: sourceName });
        }
      }
    } catch {}
  };

  walkTranscripts(brainDir, 'desktop');
  if (fs.existsSync(path.join(agCliDir, 'brain'))) {
    walkTranscripts(path.join(agCliDir, 'brain'), 'cli');
  }

  // 5. 结构化 JSON 解析 transcript.jsonl（基于 size+mtimeMs 单文件增量缓存，去重并汇总）
  const scannedBySource = {
    desktop: {},
    cli: {}
  };
  const seenEvents = new Set();
  const newlyParsedCalls = [];

  for (let jIdx = 0; jIdx < transcriptJobs.length; jIdx++) {
    const job = transcriptJobs[jIdx];
    if (jIdx > 0 && jIdx % 15 === 0) {
      await new Promise(resolve => setImmediate(resolve));
    }
    try {
      const st = fs.statSync(job.path);
      const cachedFile = transcriptFileCache.get(job.path);
      let fileRecords = null;
      let isFreshlyParsed = false;

      if (cachedFile && cachedFile.size === st.size && cachedFile.mtimeMs === st.mtimeMs) {
        fileRecords = cachedFile.records;
      } else {
        isFreshlyParsed = true;
        fileRecords = [];
        const content = fs.readFileSync(job.path, 'utf8');
        const lines = content.split(/\r?\n/);
        for (let i = 0; i < lines.length; i++) {
          const line = lines[i];
          if (!line || !line.trim()) continue;
          let event = null;
          try {
            event = JSON.parse(line);
          } catch {
            continue;
          }

          let dateKey = null;
          if (event.created_at) {
            const d = new Date(event.created_at);
            if (!Number.isNaN(d.getTime())) {
              dateKey = formatLocalDateKey(d);
            }
          }

          let inp = 0, outp = 0, cap = 0, thinking = 0;
          let model = event.chatModel?.model || event.chatModel?.responseModel || event.model || event.modelId || '';

          if (event.input_tokens != null || event.output_tokens != null || event.cache_read_tokens != null) {
            inp = Number(event.input_tokens || 0);
            outp = Number(event.output_tokens || 0);
            cap = Number(event.cache_read_tokens || 0);
            thinking = Number(event.thinking_output_tokens || 0);
          } else if (event.chatModel?.usage) {
            const u = event.chatModel.usage;
            inp = Number(u.inputTokens || 0);
            outp = Number(u.outputTokens || 0);
            cap = Number(u.cacheReadTokens || 0);
            thinking = Number(u.thinkingOutputTokens || 0);
          }

          const tot = inp + outp + cap;
          if (tot > 0 && dateKey) {
            const eventId = event.callId || event.responseId || event.chatModel?.usage?.responseId || `${job.path}#${event.step_index ?? i}`;
            const modelKey = normalizeModelId(model);
            const brainConvMatch = String(job.path || '').match(/[\\/]brain[\\/]([^\\/]+)[\\/]/);
            const transcriptCascadeId = event.cascadeId || (brainConvMatch && brainConvMatch[1]) || path.basename(job.path, '.jsonl');
            const reqObj = {
              callId: eventId,
              source: job.source,
              cascadeId: transcriptCascadeId,
              model,
              modelKey,
              inputTokens: inp,
              cacheTokens: cap,
              cacheReadTokens: cap,
              outputTokens: outp,
              thinkingTokens: thinking,
              totalTokens: tot,
              status: 'final',
              isEstimated: false,
              date: dateKey,
              created_at: event.created_at || null,
              timestamp: event.created_at ? new Date(event.created_at).getTime() : Date.now()
            };

            fileRecords.push({
              eventId,
              dateKey,
              inp,
              outp,
              cap,
              tot,
              reqObj
            });
          } else if (dateKey) {
            fileRecords.push({ dateKey, tot: 0 });
          }
        }
        if (transcriptFileCache.size > 1000) {
          const oldestKey = transcriptFileCache.keys().next().value;
          if (oldestKey) transcriptFileCache.delete(oldestKey);
        }
        transcriptFileCache.set(job.path, { size: st.size, mtimeMs: st.mtimeMs, records: fileRecords });
      }

      for (let rIdx = 0; rIdx < fileRecords.length; rIdx++) {
        const rec = fileRecords[rIdx];
        if (rec.dateKey) registerDate(rec.dateKey);
        if (!rec.tot || !rec.eventId) continue;
        if (seenEvents.has(rec.eventId)) continue;
        seenEvents.add(rec.eventId);

        const srcMap = scannedBySource[job.source] || scannedBySource.desktop;
        if (!srcMap[rec.dateKey]) {
          srcMap[rec.dateKey] = { total: 0, input: 0, output: 0, cache: 0, steps: 0 };
        }
        srcMap[rec.dateKey].total += rec.tot;
        srcMap[rec.dateKey].input += rec.inp;
        srcMap[rec.dateKey].output += rec.outp;
        srcMap[rec.dateKey].cache += rec.cap;
        srcMap[rec.dateKey].steps += 1;

        if (isFreshlyParsed && rec.reqObj.callId) {
          newlyParsedCalls.push(rec.reqObj);
        }
      }
    } catch {}
  }

  // 6. 与旧归档做差异合并，防止简单相加或 Math.max 抹杀 CLI 增量
  // 规则：若 (desktop + cli) < legacyV1，则把差额保留为 legacyUnallocated；否则认为已被新日志完全覆盖
  const legacyDaily = legacyV1Archive.dailyMap || {};
  const mergedDesktop = { ...(archiveV2.dailyMapBySource?.desktop || {}), ...scannedBySource.desktop };
  const mergedCli = { ...(archiveV2.dailyMapBySource?.cli || {}), ...scannedBySource.cli };
  const mergedLegacyUnallocated = {};

  const allDateKeys = new Set([
    ...Object.keys(legacyDaily),
    ...Object.keys(mergedDesktop),
    ...Object.keys(mergedCli)
  ]);

  const localDailyMapAll = {};
  for (const k of Array.from(allDateKeys).sort()) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(k)) continue;
    registerDate(k);
    const dRec = mergedDesktop[k] || { total: 0, input: 0, output: 0, cache: 0, steps: 0 };
    const cRec = mergedCli[k] || { total: 0, input: 0, output: 0, cache: 0, steps: 0 };
    const lRec = legacyDaily[k] || { total: 0, input: 0, output: 0, cache: 0, steps: 0 };

    const scannedSum = (dRec.total || 0) + (cRec.total || 0);
    let unallocatedDiff = Math.max(0, (lRec.total || 0) - scannedSum);

    if (unallocatedDiff > 0) {
      mergedLegacyUnallocated[k] = {
        total: unallocatedDiff,
        input: Math.max(0, (lRec.input || 0) - (dRec.input || 0) - (cRec.input || 0)),
        output: Math.max(0, (lRec.output || 0) - (dRec.output || 0) - (cRec.output || 0)),
        cache: Math.max(0, (lRec.cache || 0) - (dRec.cache || 0) - (cRec.cache || 0)),
        steps: Math.max(0, (lRec.steps || 0) - (dRec.steps || 0) - (cRec.steps || 0))
      };
    }

    const unRec = mergedLegacyUnallocated[k] || { total: 0, input: 0, output: 0, cache: 0, steps: 0 };
    localDailyMapAll[k] = {
      total: (dRec.total || 0) + (cRec.total || 0) + (unRec.total || 0),
      input: (dRec.input || 0) + (cRec.input || 0) + (unRec.input || 0),
      output: (dRec.output || 0) + (cRec.output || 0) + (unRec.output || 0),
      cache: (dRec.cache || 0) + (cRec.cache || 0) + (unRec.cache || 0),
      steps: (dRec.steps || 0) + (cRec.steps || 0) + (unRec.steps || 0)
    };
  }

  // 6.5 读取并合并 SSH 远端主机已同步的按天用量缓存（独立文件存储，不污染本机 v1/v2 归档与本机周期占比）
  const now = new Date();
  const todayKey = formatLocalDateKey(now);
  const localEarliestDate = earliestDate || todayKey;
  const localInstallId = readLocalInstallationId(agDir);
  const remoteStore = loadRemoteTokenUsageStore(options.agDir ? agDir : undefined);
  const preLedgerCalls = Object.values(loadPricingLedger(options.agDir ? agDir : undefined).calls || {});
  const remoteAgg = aggregateRemoteTokenUsage(remoteStore, {
    localInstallationId: localInstallId,
    todayKey,
    ledgerCalls: preLedgerCalls,
  });
  const mergedSsh = remoteAgg.dailyMap;
  if (remoteAgg.earliestDate) registerDate(remoteAgg.earliestDate);

  const dailyMapAll = {};
  addDailyMapInto(dailyMapAll, localDailyMapAll);
  addDailyMapInto(dailyMapAll, mergedSsh);

  // 7. 计算各项聚合统计指标
  const monthPrefix = todayKey.slice(0, 7);
  const yearPrefix = todayKey.slice(0, 4);
  if (!earliestDate) earliestDate = todayKey;

  let grandTotalTokens = 0, totalInputTokens = 0, totalOutputTokens = 0, totalCacheTokens = 0, totalSteps = 0;
  let todayTokens = 0, monthTokens = 0, yearTokens = 0;

  for (const [k, v] of Object.entries(dailyMapAll)) {
    if (!v) continue;
    grandTotalTokens += v.total || 0;
    totalInputTokens += v.input || 0;
    totalOutputTokens += v.output || 0;
    totalCacheTokens += v.cache || 0;
    totalSteps += v.steps || 0;
    if (k === todayKey) todayTokens += v.total || 0;
    if (k.startsWith(monthPrefix)) monthTokens += v.total || 0;
    if (k.startsWith(yearPrefix)) yearTokens += v.total || 0;
  }

  // 计算本期（本月自然月）分类汇总与步骤数
  let currentMonthInput = 0, currentMonthOutput = 0, currentMonthCache = 0, currentMonthSteps = 0;
  for (const [k, v] of Object.entries(dailyMapAll)) {
    if (k.startsWith(monthPrefix) && v) {
      currentMonthInput += v.input || 0;
      currentMonthOutput += v.output || 0;
      currentMonthCache += v.cache || 0;
      currentMonthSteps += v.steps || 0;
    }
  }

  const localTotalConversations = Math.max(
    legacyV1Archive.maxConversations || 0,
    transcriptJobs.length,
    desktopPbCount + cliPbCount
  );
  const totalConversations = localTotalConversations + (remoteAgg.conversationsCount || 0);

  // 8. 自动识别套餐与用户自定义设置合并（实际读取优先于自定义优先于未知）
  const fetchedLivePlanStatus = await fetchUserStatusFromHost(options);
  const liveFetchSucceeded = Boolean(fetchedLivePlanStatus);
  const usedArchiveFallback = !liveFetchSucceeded && Boolean(archiveV2.planStatus);
  let livePlanStatus = fetchedLivePlanStatus;
  if (!livePlanStatus) {
    livePlanStatus = archiveV2.planStatus || parseUserPlanStatus(null);
  }

  const customSettingsAll = loadCustomPlanSettings(agDir);
  const currentAccountKey = liveFetchSucceeded
    ? (livePlanStatus?.email || null)
    : (livePlanStatus?.email || archiveV2.planStatus?.email || null);
  const currentCustom = resolveAccountCustomPlan(customSettingsAll, currentAccountKey);

  const effectivePlanStatus = resolveEffectivePlanStatus(livePlanStatus, currentCustom, {
    cachedLivePlan: liveFetchSucceeded ? null : archiveV2.planStatus,
    currentEmail: currentAccountKey
  });
  if (usedArchiveFallback && effectivePlanStatus && typeof effectivePlanStatus === 'object') {
    effectivePlanStatus.isArchiveFallback = true;
  }

  // 结合持久化逐请求账本与本次新解析的调用（仅统计 Token 与测速样本）
  if (newlyParsedCalls.length) {
    recordModelCalls(newlyParsedCalls, {
      agDir: options.agDir ? agDir : undefined,
      accountEmail: liveFetchSucceeded ? (livePlanStatus?.email || null) : null
    });
  }
  const mergedCalls = Object.values(loadPricingLedger(options.agDir ? agDir : undefined).calls || {});

  // 9. 本机重置周期（周/主额度窗口）自动追踪与拼车对账汇总（包含从本机发起的同账号 SSH 调用）
  const liveGroups = Array.isArray(livePlanStatus?.modelQuotaGroups) ? livePlanStatus.modelQuotaGroups : [];
  if (!options.agDir && liveFetchSucceeded && currentAccountKey && liveGroups.length > 0 && cachedHostUserStatusAt > 0) {
    const normLocalEmail = normalizeEmailKey(currentAccountKey);
    for (const [k, entry] of remoteHostUserStatusCache.entries()) {
      if (
        entry?.data &&
        normalizeEmailKey(entry.data.email) === normLocalEmail &&
        (Number(entry.at) || 0) < cachedHostUserStatusAt
      ) {
        remoteHostUserStatusCache.set(k, {
          data: { ...entry.data, modelQuotaGroups: liveGroups },
          at: cachedHostUserStatusAt,
        });
      }
    }
  }
  const quotaCycleSummary = reconcileAndBuildQuotaCycleSummary({
    agDir,
    accountEmail: currentAccountKey,
    tierName: effectivePlanStatus?.tierName || null,
    liveGroups,
    liveFetchSucceeded: liveFetchSucceeded && options.skipQuotaCycleReconcile !== true,
    customSettingsAll,
    calls: mergedCalls,
    now: Number.isFinite(Number(options.now)) ? Number(options.now) : now.getTime(),
  });

  const speedRecords = mergedCalls
    .filter(c => isValidSpeedSample(c))
    .map(c => ({
      callId: c.callId,
      model: c.model,
      modelExactId: c.modelExactId || resolveStableModelId(c, livePlanStatus?.cascadeModelConfigs || []) || null,
      modelLabel: c.modelLabel || c.model || null,
      effort: c.effort || null,
      inputTokens: c.inputTokens,
      cacheReadTokens: c.cacheReadTokens ?? c.cacheTokens ?? 0,
      outputTokens: c.outputTokens,
      ttftSec: c.ttftSec ?? null,
      streamingSec: c.streamingSec ?? null,
      durationSec: c.durationSec,
      tps: c.tps ?? null,
      origin: c.origin === 'speed-test' ? 'speed-test' : 'chat',
      status: c.status,
      isEstimated: Boolean(c.isEstimated),
      date: c.date || null,
      created_at: c.created_at || null,
      timestamp: getCallSortTimestamp(c) || null
    }));

  const compactModelConfigs = Array.isArray(livePlanStatus?.cascadeModelConfigs)
    ? livePlanStatus.cascadeModelConfigs.map(sanitizeCascadeModelConfig).filter(Boolean)
    : [];

  const out = {
    schemaVersion: '0.8.3',
    version: '0.8.3',
    updatedAt: `${todayKey} ${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}:${String(now.getSeconds()).padStart(2, '0')}`,
    firstUseDate: earliestDate,
    speedRecords,
    cascadeModelConfigs: compactModelConfigs,
    modelCapabilitiesById: livePlanStatus?.availableModelDetails || null,
    currentPeriod: {
      key: monthPrefix,
      label: `${monthPrefix} (自然月)`,
      isCurrentMonth: true
    },
    sources: {
      desktop: {
        conversationsCount: desktopPbCount,
        transcriptsCount: transcriptJobs.filter(j => j.source === 'desktop').length
      },
      cli: {
        dirExists: fs.existsSync(agCliDir),
        conversationsCount: cliPbCount,
        transcriptsCount: transcriptJobs.filter(j => j.source === 'cli').length
      },
      ssh: {
        hostsCount: remoteAgg.hosts.length,
        conversationsCount: remoteAgg.conversationsCount,
        transcriptsCount: remoteAgg.transcriptsCount,
        hosts: remoteAgg.hosts
      }
    },
    planStatus: effectivePlanStatus,
    rawPlanStatus: livePlanStatus,
    customPlanSettings: currentCustom,
    uiPreferences: customSettingsAll.uiPreferences || {},
    quotaCycleSummary,
    summary: {
      grandTotalTokens,
      totalInputTokens,
      totalOutputTokens,
      totalCacheTokens,
      todayTokens,
      monthTokens,
      yearTokens,
      currentMonthInput,
      currentMonthOutput,
      currentMonthCache,
      totalSteps,
      totalConversations,
      firstUseDate: earliestDate,
      activeDaysCount: Object.keys(dailyMapAll).length
    },
    dailyMap: dailyMapAll,
    dailyMapBySource: {
      all: dailyMapAll,
      desktop: mergedDesktop,
      cli: mergedCli,
      ssh: mergedSsh,
      legacyUnallocated: mergedLegacyUnallocated
    },
    dailyMapByRemoteHost: remoteAgg.dailyMapByHost
  };

  // 检查是否已被后续强制并发采集超越：若已过时，放弃写盘与更新全局缓存
  if (!options.agDir && thisScanSeq !== currentScanSequence) {
    return out;
  }

  // 持久化保存到 v2 与 v1 归档（严格仅落盘本机用量，防止 SSH 远端用量混入 legacyUnallocated 导致重复累加）
  try {
    let localGrandTotal = 0;
    let localSteps = 0;
    for (const v of Object.values(localDailyMapAll)) {
      if (!v) continue;
      localGrandTotal += v.total || 0;
      localSteps += v.steps || 0;
    }
    const archiveSig = `${agDir}|${localEarliestDate}|${localTotalConversations}|${localGrandTotal}|${localSteps}|${effectivePlanStatus?.tierKey || ''}|${effectivePlanStatus?.tierName || ''}|${effectivePlanStatus?.email || ''}`;
    const shouldWriteArchive = options.agDir || archiveSig !== collectTokenHistoryAsync._lastArchiveSig || !fs.existsSync(archivePathV2) || !fs.existsSync(archivePathV1);
    if (shouldWriteArchive) {
      collectTokenHistoryAsync._lastArchiveSig = archiveSig;
      const persistedPlanStatus = effectivePlanStatus && effectivePlanStatus.isArchiveFallback
        ? { ...effectivePlanStatus }
        : effectivePlanStatus;
      if (persistedPlanStatus && persistedPlanStatus.isArchiveFallback) {
        delete persistedPlanStatus.isArchiveFallback;
      }
      const v2Payload = {
        version: '2.0.0',
        firstUseDate: localEarliestDate,
        updatedAt: out.updatedAt,
        maxConversations: localTotalConversations,
        planStatus: persistedPlanStatus,
        dailyMapBySource: {
          all: localDailyMapAll,
          desktop: mergedDesktop,
          cli: mergedCli,
          legacyUnallocated: mergedLegacyUnallocated
        }
      };
      safeWriteJsonSync(archivePathV2, v2Payload);

      // 同时写回 v1 格式以保持向下完全兼容（仅包含本机用量）
      const v1Payload = {
        firstUseDate: localEarliestDate,
        maxConversations: localTotalConversations,
        updatedAt: out.updatedAt,
        dailyMap: localDailyMapAll
      };
      safeWriteJsonSync(archivePathV1, v1Payload);
    }
  } catch {}

  if (!options.agDir) {
    cachedTokenHistory = out;
    cachedTokenHistoryAt = Date.now();
    cachedLocalTokenBase = {
      agDir,
      localDailyMapAll,
      localTotalConversations,
      localEarliestDate,
    };
  }
  return out;
  })();

  if (!options.agDir) {
    const tracked = runner.finally(() => {
      if (activeScanPromise === tracked) activeScanPromise = null;
    });
    activeScanPromise = tracked;
    return tracked;
  }
  return runner;
}

function collectTokenHistory(options = {}) {
  // 同步封装：如果缓存可用直接返回，否则启动异步刷新并返回缓存或空壳
  const hasPendingLocalQuotaRefresh = !options.agDir && pendingQuotaForceRefreshHosts.has('local');
  if (!options.force && !hasPendingLocalQuotaRefresh && !options.agDir && cachedTokenHistory && Date.now() - cachedTokenHistoryAt < TOKEN_HISTORY_CACHE_TTL_MS) {
    return cachedTokenHistory;
  }
  // 触发异步更新
  void collectTokenHistoryAsync(options);
  return cachedTokenHistory || {
    schemaVersion: '0.8.3',
    version: '0.8.3',
    loading: true,
    updatedAt: '',
    firstUseDate: null,
    planStatus: parseUserPlanStatus(null),
    summary: { grandTotalTokens: 0, todayTokens: 0, monthTokens: 0, yearTokens: 0, totalConversations: 0, activeDaysCount: 0 },
    dailyMap: {},
    dailyMapBySource: { all: {}, desktop: {}, cli: {}, ssh: {} }
  };
}

function resolveQuotaCycleContext(payload = {}, options = {}) {
  const targetDir = typeof options === 'string'
    ? options
    : (options?.agDir || payload?.agDir || null);
  const isRemoteScope = options?.isRemoteScope === true || payload?.isRemoteScope === true;
  const home = process.env.USERPROFILE || os.homedir();
  const agDir = targetDir || process.env.AG_DIR || path.join(home, '.gemini', 'antigravity');
  const accountEmail = normalizeEmailKey(
    (isRemoteScope
      ? (options?.accountEmail || payload?.accountEmail)
      : (payload?.accountEmail || options?.accountEmail)) ||
    (!targetDir && !isRemoteScope ? (cachedHostUserStatus?.email || cachedTokenHistory?.planStatus?.email || '') : '')
  );
  const tierName =
    payload?.tierName ||
    options?.tierName ||
    (!targetDir && !isRemoteScope ? (cachedHostUserStatus?.tierName || cachedTokenHistory?.planStatus?.tierName || null) : null);
  const quotaGroups = Array.isArray(options?.quotaGroups)
    ? options.quotaGroups
    : (Array.isArray(payload?.quotaGroups)
        ? payload.quotaGroups
        : (!targetDir && !isRemoteScope
            ? (cachedHostUserStatus?.modelQuotaGroups || cachedTokenHistory?.rawPlanStatus?.modelQuotaGroups || [])
            : []));
  const now = Number.isFinite(Number(options?.now)) ? Number(options.now) : Date.now();
  const ledgerCalls = Object.values(loadPricingLedger(targetDir || undefined).calls || {});
  return { targetDir, isRemoteScope, agDir, accountEmail, tierName, quotaGroups, now, ledgerCalls };
}

function syncCachedLocalQuotaCycleSummary(ctx, summary) {
  if (ctx.targetDir) return;
  if (!ctx.isRemoteScope || normalizeEmailKey(cachedTokenHistory?.planStatus?.email) === ctx.accountEmail) {
    if (cachedTokenHistory) cachedTokenHistory.quotaCycleSummary = summary;
    cachedTokenHistoryAt = 0;
  }
}

function saveQuotaCycleConfig(payload = {}, options = {}) {
  const ctx = resolveQuotaCycleContext(payload, options);
  if (!ctx.accountEmail) {
    return { ok: false, error: '当前未识别到已登录账号' };
  }
  const store = loadQuotaCycleStore(ctx.agDir);
  const upd = updateAccountQuotaShareConfig(store, ctx.accountEmail, payload || {});
  if (!upd.ok) return upd;
  const saved = saveQuotaCycleStore(store, ctx.agDir);
  if (!saved.ok) {
    return { ok: false, error: saved.error || '保存周期配置失败' };
  }
  const summary = buildQuotaCycleSummary({
    accountEmail: ctx.accountEmail,
    tierName: ctx.tierName,
    quotaGroups: ctx.quotaGroups,
    calls: ctx.ledgerCalls,
    store,
    now: ctx.now
  });
  syncCachedLocalQuotaCycleSummary(ctx, summary);
  return { ok: true, config: upd.config, summary };
}

function resetQuotaCycleManual(payload = {}, options = {}) {
  const ctx = resolveQuotaCycleContext(payload, options);
  if (!ctx.accountEmail) {
    return { ok: false, error: '当前未识别到已登录账号' };
  }
  const store = loadQuotaCycleStore(ctx.agDir);
  const resetRes = manualResetAccountQuotaCycle(store, ctx.accountEmail, {
    groupKey: payload?.groupKey || null,
    quotaGroups: ctx.quotaGroups,
    now: ctx.now
  });
  if (!resetRes.ok) return resetRes;
  const saved = saveQuotaCycleStore(store, ctx.agDir);
  if (!saved.ok) {
    return { ok: false, error: saved.error || '保存周期重置状态失败' };
  }
  const summary = buildQuotaCycleSummary({
    accountEmail: ctx.accountEmail,
    tierName: ctx.tierName,
    quotaGroups: ctx.quotaGroups,
    calls: ctx.ledgerCalls,
    store,
    now: ctx.now
  });
  syncCachedLocalQuotaCycleSummary(ctx, summary);
  return { ok: true, resetKeys: resetRes.resetKeys, summary };
}

function calibrateQuotaCycleGroup(payload = {}, options = {}) {
  const ctx = resolveQuotaCycleContext(payload, options);
  if (!ctx.accountEmail) {
    return { ok: false, error: '当前未识别到已登录账号' };
  }
  const store = loadQuotaCycleStore(ctx.agDir);
  if (ctx.quotaGroups.length > 0) {
    const recRes = reconcileAccountQuotaCycles(store, ctx.accountEmail, ctx.quotaGroups, {
      now: ctx.now,
      calls: ctx.ledgerCalls
    });
    if (recRes.changed) {
      saveQuotaCycleStore(store, ctx.agDir);
    }
  }
  const curSummary = buildQuotaCycleSummary({
    accountEmail: ctx.accountEmail,
    tierName: ctx.tierName,
    quotaGroups: ctx.quotaGroups,
    calls: ctx.ledgerCalls,
    store,
    now: ctx.now
  });
  const targetKey = payload?.groupKey ? String(payload.groupKey).trim().toLowerCase() : null;
  const group = targetKey
    ? curSummary.groups.find(g => g.groupKey === targetKey)
    : curSummary.groups[0];
  if (!group) {
    return { ok: false, error: '未找到对应的配额池' };
  }

  let nextRefTokens = null;
  if (payload?.clearReference === true) {
    nextRefTokens = null;
  } else if (payload?.actualPct !== undefined && payload?.actualPct !== null && payload?.actualPct !== '') {
    const pctNum = Number(payload.actualPct);
    if (!Number.isFinite(pctNum) || pctNum <= 0 || pctNum > 100) {
      return { ok: false, error: '请输入 0~100 之间的有效百分比' };
    }
    if (!group.weightedTokens || group.weightedTokens <= 0) {
      return { ok: false, error: '本轮本机暂无消耗记录，请先使用后再按百分比校准' };
    }
    nextRefTokens = Math.round(group.weightedTokens / (pctNum / 100));
  } else {
    if (!group.canCalibrate || !group.suggestedReferenceWeightedTokens) {
      return { ok: false, error: '本轮需先累计至少 2% 本机观测降幅且有本机消耗记录后才可一键校准' };
    }
    nextRefTokens = group.suggestedReferenceWeightedTokens;
  }

  const upd = updateAccountQuotaShareConfig(store, ctx.accountEmail, {
    groups: {
      [group.groupKey]: {
        referenceWeightedTokens: nextRefTokens
      }
    }
  });
  if (!upd.ok) return upd;
  const saved = saveQuotaCycleStore(store, ctx.agDir);
  if (!saved.ok) {
    return { ok: false, error: saved.error || '保存校准基准失败' };
  }
  const nextSummary = buildQuotaCycleSummary({
    accountEmail: ctx.accountEmail,
    tierName: ctx.tierName,
    quotaGroups: ctx.quotaGroups,
    calls: ctx.ledgerCalls,
    store,
    now: ctx.now
  });
  syncCachedLocalQuotaCycleSummary(ctx, nextSummary);
  return {
    ok: true,
    groupKey: group.groupKey,
    referenceWeightedTokens: nextRefTokens,
    observedAccountDrop: group.observedAccountDrop,
    calibrationDrop: group.calibrationDrop,
    summary: nextSummary
  };
}

module.exports = {
  sanitizeCascadeModelConfig,
  parseAvailableModelsResponse,
  mergeModelCapabilitiesIntoConfigs,
  fetchUserStatusFromHost,
  collectTokenHistory,
  collectTokenHistoryAsync,
  TOKEN_HISTORY_CACHE_TTL_MS,
  isCompanionOrTempFile,
  formatLocalDateKey,
  recordModelCalls,
  markConversationTurnCompleted,
  scheduleQuotaBaselineRefresh,
  invalidateLocalAccountCaches,
  invalidateRemoteAccountCaches,
  getCachedRemoteHostUserStatus,
  getCachedRemoteHostEmail,
  QUOTA_FORCE_REFRESH_MIN_INTERVAL_MS,
  flushPricingLedger,
  loadPricingLedger,
  savePricingLedger,
  setBoundedMap,
  getPricingLedgerPath,
  getLedgerJournalPath,
  compactPricingLedgerAtPath,
  pruneLedgerCallsByRetention,
  resetPricingLedgerStateForTest,
  LEDGER_RETENTION_DAYS,
  LEDGER_JOURNAL_MAX_BYTES,
  isSyntheticCall,
  quarantineSyntheticCalls,
  getCustomPlanPath,
  sanitizeAccountPlanEntry,
  loadCustomPlanSettings,
  saveCustomPlanSettings,
  saveCustomPlanSettingsDetailed,
  setCustomPlanForAccount,
  clearCustomPlanForAccount,
  resolveAccountCustomPlan,
  getPluginSettings,
  savePluginSettings,
  saveQuotaCycleConfig,
  resetQuotaCycleManual,
  calibrateQuotaCycleGroup,
  getRemoteTokenUsagePath,
  loadRemoteTokenUsageStore,
  saveRemoteTokenUsageStore,
  upsertRemoteHostTokenUsage,
  aggregateRemoteTokenUsage,
  waitForRemoteTokenSyncsForTest,
  resetRemoteTokenSyncCollectorStateForTest,
};
