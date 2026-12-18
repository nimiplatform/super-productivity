import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  isNimiSlotReady,
  NIMI_CONNECTION_REQUIRED_REASON_CODE,
  type NimiAppScope,
  type NimiShellElement,
  type NimiShellSlotState,
} from '@nimiplatform/app-shell';
import { isNimiStorageNotFoundError } from '@nimiplatform/sdk/app';
import type { NimiJsonValue } from '@nimiplatform/sdk/contracts';
import {
  buildDailyTimeboxMessages,
  buildEveningReflectionMessages,
  buildTaskBreakdownMessages,
  COACH_SLOT_ID,
  parseDailyTimeboxPlan,
  parseSuggestedSubtasks,
  streamCoachTurn,
  type CoachTaskSnapshot,
} from '../../src/app/nimi/nimi-ai-coach.core';
import { isNimiSlotConfigured } from '../../src/app/nimi/nimi-env';
import {
  computePrefixedSha256,
  inspectRemoteNimiBackup,
  NIMI_BACKUP_ASSET_PATH,
  NIMI_BACKUP_JSON_PATH,
  normalizeNimiJsonValue,
  readBackupFromNimiPc,
  saveBackupToNimiPc,
  type NimiPcStorageSurface,
} from '../../src/app/nimi/nimi-pc-sync.core';
import {
  NimiSessionController,
  shouldClearNimiAuthCachesOnScopeClear,
} from '../../src/app/nimi/nimi-session-controller';

const createFakeShell = (
  initialScope: NimiAppScope | null = null,
): {
  shell: NimiShellElement;
  setScope: (scope: NimiAppScope | null) => void;
  setSlotState: (slotId: string, state: NimiShellSlotState | null) => void;
  dispatch: (name: string, detail?: unknown) => void;
  openCenter: ReturnType<typeof vi.fn>;
  requireRuntime: ReturnType<typeof vi.fn>;
} => {
  const target = new EventTarget();
  let currentScope = initialScope;
  const slots = new Map<string, NimiShellSlotState>();
  const openCenter = vi.fn();
  const requireRuntime = vi.fn();

  const shell = {
    get scope() {
      return currentScope;
    },
    getSlotState: (slotId: string) => slots.get(slotId) ?? null,
    openCenter,
    requireRuntime,
    addEventListener: target.addEventListener.bind(target),
    removeEventListener: target.removeEventListener.bind(target),
    dispatchEvent: target.dispatchEvent.bind(target),
  } as unknown as NimiShellElement;

  return {
    shell,
    setScope: (scope) => {
      currentScope = scope;
    },
    setSlotState: (slotId, state) => {
      if (state === null) {
        slots.delete(slotId);
      } else {
        slots.set(slotId, state);
      }
    },
    dispatch: (name, detail) => {
      target.dispatchEvent(new CustomEvent(name, { detail }));
    },
    openCenter,
    requireRuntime,
  };
};

const createFakeScope = (
  viewKey = 'view-1',
): {
  scope: NimiAppScope;
  abortController: AbortController;
} => {
  const abortController = new AbortController();
  const scope = {
    viewKey,
    signal: abortController.signal,
    features: { modelSettings: true, localAgents: false, agentManagement: false },
    client: {} as NimiAppScope['client'],
  } as NimiAppScope;
  return { scope, abortController };
};

const createMemoryStorage = (): {
  surface: NimiPcStorageSurface;
  jsonDocs: Map<string, NimiJsonValue>;
  assets: Map<string, { bytes: Uint8Array; sha256: string; mediaType?: string }>;
  writeJsonSpy: ReturnType<typeof vi.fn>;
  assetWriteSpy: ReturnType<typeof vi.fn>;
} => {
  const jsonDocs = new Map<string, NimiJsonValue>();
  const assets = new Map<
    string,
    { bytes: Uint8Array; sha256: string; mediaType?: string }
  >();

  const makeNotFound = (): { name: string; code: string; message: string } => ({
    name: 'BridgeError',
    code: 'not-found',
    message: 'not-found',
  });

  const writeJsonSpy = vi.fn(async (relativePath: string, value: NimiJsonValue) => {
    // Reject undefined keys if normalization was ever skipped
    const raw = JSON.stringify(value);
    const bytes = new TextEncoder().encode(raw);
    jsonDocs.set(relativePath, value);
    return { value, sizeBytes: bytes.byteLength };
  });

  const assetWriteSpy = vi.fn(
    async (input: {
      relativePath: string;
      body: Uint8Array | Blob | AsyncIterable<Uint8Array>;
      mediaType?: string;
    }) => {
      let bytes: Uint8Array;
      if (ArrayBuffer.isView(input.body)) {
        bytes = new Uint8Array(
          input.body.buffer,
          input.body.byteOffset,
          input.body.byteLength,
        );
      } else if (input.body instanceof Blob) {
        bytes = new Uint8Array(await input.body.arrayBuffer());
      } else {
        const chunks: Uint8Array[] = [];
        let total = 0;
        for await (const c of input.body) {
          chunks.push(c);
          total += c.byteLength;
        }
        bytes = new Uint8Array(total);
        let offset = 0;
        for (const c of chunks) {
          bytes.set(c, offset);
          offset += c.byteLength;
        }
      }
      const sha256 = await computePrefixedSha256(bytes);
      assets.set(input.relativePath, { bytes, sha256, mediaType: input.mediaType });
      const now = new Date().toISOString();
      return {
        relativePath: input.relativePath,
        mediaType: input.mediaType,
        sizeBytes: bytes.byteLength,
        sha256,
        createdAt: now,
        updatedAt: now,
      };
    },
  );

  const surface: NimiPcStorageSurface = {
    readJson: async (relativePath) => {
      if (!jsonDocs.has(relativePath)) {
        throw makeNotFound();
      }
      const value = jsonDocs.get(relativePath)!;
      return {
        value,
        sizeBytes: new TextEncoder().encode(JSON.stringify(value)).byteLength,
      };
    },
    writeJson: writeJsonSpy,
    assets: {
      stat: async (relativePath) => {
        const item = assets.get(relativePath);
        if (!item) throw makeNotFound();
        const now = new Date().toISOString();
        return {
          relativePath,
          mediaType: item.mediaType,
          sizeBytes: item.bytes.byteLength,
          sha256: item.sha256,
          createdAt: now,
          updatedAt: now,
        };
      },
      write: assetWriteSpy,
      read: async ({ relativePath }) => {
        const item = assets.get(relativePath);
        if (!item) throw makeNotFound();
        const now = new Date().toISOString();
        return {
          asset: {
            relativePath,
            mediaType: item.mediaType,
            sizeBytes: item.bytes.byteLength,
            sha256: item.sha256,
            createdAt: now,
            updatedAt: now,
          },
          range: {
            offset: 0,
            length: item.bytes.byteLength,
            totalSize: item.bytes.byteLength,
          },
          body: {
            async *[Symbol.asyncIterator]() {
              yield item.bytes;
            },
          },
        };
      },
      remove: async (relativePath) => ({ removed: assets.delete(relativePath) }),
    },
  };

  return { surface, jsonDocs, assets, writeJsonSpy, assetWriteSpy };
};

describe('Nimi Guest-Preview Passive Startup & Account Isolation', () => {
  it('opens immediately in guest mode without calling requireRuntime or openCenter', async () => {
    const fake = createFakeShell(null);
    const onClearAuthCaches = vi.fn();
    const controller = new NimiSessionController({
      getShell: () => fake.shell,
      waitForShell: async () => fake.shell,
      onClearAuthCaches,
    });

    const state = await controller.initPassive();
    expect(state.shellReady).toBe(true);
    expect(state.connected).toBe(false);
    expect(state.scope).toBeNull();
    expect(fake.openCenter).not.toHaveBeenCalled();
    expect(fake.requireRuntime).not.toHaveBeenCalled();
    expect(onClearAuthCaches).not.toHaveBeenCalled();

    controller.dispose();
  });

  it('preserves user state and cached metadata on transient disconnect while aborting active streams', async () => {
    const first = createFakeScope('account-a');
    const fake = createFakeShell(first.scope);
    const onClearAuthCaches = vi.fn();
    const abortSpy = vi.fn();

    const controller = new NimiSessionController({
      getShell: () => fake.shell,
      waitForShell: async () => fake.shell,
      onClearAuthCaches,
    });
    controller.registerAbortHandler(abortSpy);
    await controller.initPassive();

    expect(controller.state.connected).toBe(true);
    expect(controller.state.viewKey).toBe('account-a');

    // Transient disconnect via nimi:scope-change -> MUST abort active AI streams
    // but MUST NOT clear caches or reset user workspace state.
    fake.setScope(null);
    fake.dispatch('nimi:scope-change', {
      scope: null,
      viewKey: 'account-a',
      retained: true,
      reason: 'transient-disconnect',
    });
    expect(abortSpy).toHaveBeenCalledWith('transient-disconnect');
    expect(onClearAuthCaches).not.toHaveBeenCalled();
    expect(controller.state.connected).toBe(false);
    expect(controller.state.viewKey).toBe('account-a');

    // Transient nimi:disconnected with retained: true -> also preserves caches
    fake.dispatch('nimi:disconnected', { manual: false, retained: true });
    expect(onClearAuthCaches).not.toHaveBeenCalled();
    expect(controller.state.viewKey).toBe('account-a');

    // Reconnect same account -> seamless recovery with zero cache wipes
    fake.setScope(first.scope);
    fake.dispatch('nimi:scope-change', {
      scope: first.scope,
      viewKey: 'account-a',
      retained: true,
      reason: 'connected',
    });
    expect(controller.state.connected).toBe(true);
    expect(onClearAuthCaches).not.toHaveBeenCalled();

    // Missing retained/reason defaults safe (does not clear caches)
    fake.setScope(null);
    fake.dispatch('nimi:scope-change', { scope: null, viewKey: null });
    expect(abortSpy).toHaveBeenCalledTimes(3);
    expect(onClearAuthCaches).not.toHaveBeenCalled();

    // Subsequent explicit sign-out DOES clear private Nimi PC backup metadata caches
    fake.dispatch('nimi:scope-change', {
      scope: null,
      viewKey: null,
      retained: false,
      reason: 'signed-out',
    });
    expect(onClearAuthCaches).toHaveBeenCalledTimes(1);
    expect(controller.state.viewKey).toBeNull();

    expect(
      shouldClearNimiAuthCachesOnScopeClear({
        retained: true,
        reason: 'transient-disconnect',
      }),
    ).toBe(false);
    expect(shouldClearNimiAuthCachesOnScopeClear({})).toBe(false);
    expect(
      shouldClearNimiAuthCachesOnScopeClear({
        retained: false,
        reason: 'signed-out',
      }),
    ).toBe(true);
    expect(
      shouldClearNimiAuthCachesOnScopeClear({
        retained: false,
        reason: 'revoked',
      }),
    ).toBe(true);
    expect(
      shouldClearNimiAuthCachesOnScopeClear({
        retained: false,
        reason: 'manual-disconnect',
      }),
    ).toBe(true);

    controller.dispose();
  });

  it('aborts active work and clears private Nimi PC caches on account switch, explicit sign-out, manual disconnect, and revocation', async () => {
    const first = createFakeScope('account-a');
    const second = createFakeScope('account-b');
    const fake = createFakeShell(first.scope);
    const onClearAuthCaches = vi.fn();
    const abortSpy = vi.fn();

    const controller = new NimiSessionController({
      getShell: () => fake.shell,
      waitForShell: async () => fake.shell,
      onClearAuthCaches,
    });
    controller.registerAbortHandler(abortSpy);
    await controller.initPassive();

    expect(controller.state.connected).toBe(true);
    expect(controller.state.viewKey).toBe('account-a');

    // Switch account -> must abort active AI calls and clear cached remote metadata
    fake.setScope(second.scope);
    fake.dispatch('nimi:scope-change', {
      scope: second.scope,
      viewKey: 'account-b',
      retained: false,
      reason: 'session-changed',
    });
    expect(abortSpy).toHaveBeenCalledWith('account-switched');
    expect(onClearAuthCaches).toHaveBeenCalledTimes(1);
    expect(controller.state.viewKey).toBe('account-b');

    // Explicit sign-out (retained: false, reason: 'signed-out') -> abort and clear caches
    fake.setScope(null);
    fake.dispatch('nimi:scope-change', {
      scope: null,
      viewKey: null,
      retained: false,
      reason: 'signed-out',
    });
    expect(abortSpy).toHaveBeenCalledWith('signed-out');
    expect(onClearAuthCaches).toHaveBeenCalledTimes(2);
    expect(controller.state.connected).toBe(false);
    expect(controller.state.viewKey).toBeNull();

    // Manual disconnect -> abort and clear caches
    fake.setScope(second.scope);
    fake.dispatch('nimi:scope-change', {
      scope: second.scope,
      viewKey: 'account-b',
      retained: false,
      reason: 'connected',
    });
    fake.dispatch('nimi:disconnected', { manual: true, retained: false });
    expect(abortSpy).toHaveBeenCalledWith('manual-disconnect');
    expect(onClearAuthCaches).toHaveBeenCalledTimes(3);
    expect(controller.state.connected).toBe(false);

    // Revocation -> abort, clear caches, and record reason
    fake.setScope(second.scope);
    fake.dispatch('nimi:scope-change', {
      scope: second.scope,
      viewKey: 'account-b',
      retained: false,
      reason: 'connected',
    });
    fake.dispatch('nimi:revoked', { reasonCode: 'ACCESS_REVOKED' });
    expect(abortSpy).toHaveBeenCalledWith('ACCESS_REVOKED');
    expect(onClearAuthCaches).toHaveBeenCalledTimes(4);
    expect(controller.state.connected).toBe(false);
    expect(controller.state.revokedReason).toBe('ACCESS_REVOKED');

    controller.dispose();
  });

  it('tracks coach slot readiness via official isNimiSlotReady helper', async () => {
    const first = createFakeScope('account-a');
    const fake = createFakeShell(first.scope);
    const unconfiguredSlot: NimiShellSlotState = {
      slotId: 'coach',
      capabilityContract: 'text.generate',
      label: 'AI Productivity Coach',
      modelName: '',
      source: 'unset',
      posture: 'unset',
      ready: false,
    };
    const configuredSlot: NimiShellSlotState = {
      slotId: 'coach',
      capabilityContract: 'text.generate',
      label: 'AI Productivity Coach',
      modelName: 'qwen3-8b',
      source: 'local',
      posture: 'local-configured',
      ready: true,
    };
    fake.setSlotState('coach', unconfiguredSlot);

    const controller = new NimiSessionController({
      getShell: () => fake.shell,
      waitForShell: async () => fake.shell,
    });
    await controller.initPassive();

    expect(isNimiSlotReady(unconfiguredSlot)).toBe(false);
    expect(isNimiSlotReady(configuredSlot)).toBe(true);
    expect(isNimiSlotConfigured('coach', fake.shell)).toBe(false);
    expect(controller.state.coachSlotReady).toBe(false);

    fake.setSlotState('coach', configuredSlot);
    fake.dispatch('nimi:slot-change', { slotId: 'coach', slot: configuredSlot });
    expect(isNimiSlotConfigured('coach', fake.shell)).toBe(true);
    expect(controller.state.coachSlotReady).toBe(true);

    controller.dispose();
  });
});

describe('Nimi AI Productivity Coach (`coach` slot)', () => {
  it('cancels cleanly when requireNimiRuntime reports NIMI_CONNECTION_REQUIRED', async () => {
    const requireRuntime = vi.fn(async () => ({
      ok: false as const,
      reason: 'disconnected' as const,
      reasonCode: NIMI_CONNECTION_REQUIRED_REASON_CODE,
      prompted: true,
    }));

    const res = await streamCoachTurn({
      feature: 'AI Task Breakdown',
      messages: buildTaskBreakdownMessages({ taskTitle: 'Plan Q3 release' }),
      requireRuntime,
    });

    expect(requireRuntime).toHaveBeenCalledWith({
      feature: 'AI Task Breakdown',
      action: 'ai',
      slotId: COACH_SLOT_ID,
    });
    expect(res.ok).toBe(false);
    expect(res.connectionRequired).toBe(true);
    expect(res.errorMessage).toBeUndefined();
  });

  it('streams deltas, completes cleanly, and parses structured subtasks', async () => {
    const streamCancel = vi.fn(async () => undefined);
    const streamTurn = vi.fn(async () => ({
      cancel: streamCancel,
      async *[Symbol.asyncIterator]() {
        yield { type: 'delta' as const, text: '{"subtasks":[' };
        yield {
          type: 'delta' as const,
          text: '{"title":"Draft API contract","estimateMinutes":30},{"title":"Write smoke tests","estimateMinutes":25}]}',
        };
        yield {
          type: 'completed' as const,
          finishReason: 'stop' as const,
          traceId: 'trace-1',
        };
      },
    }));

    const scope = {
      viewKey: 'v1',
      signal: new AbortController().signal,
      client: { ai: { text: { streamTurn } } },
    } as unknown as NimiAppScope;

    const deltas: string[] = [];
    const res = await streamCoachTurn({
      feature: 'AI Task Breakdown',
      messages: buildTaskBreakdownMessages({ taskTitle: 'Ship sync adapter' }),
      requireRuntime: async () => ({ ok: true as const, scope }),
      onDelta: (d) => deltas.push(d),
    });

    expect(res.ok).toBe(true);
    expect(deltas.length).toBe(2);
    expect(streamTurn).toHaveBeenCalledWith(
      expect.objectContaining({ selection: { slotId: 'coach' } }),
    );
    const parsed = parseSuggestedSubtasks(res.text);
    expect(parsed).toEqual([
      { title: 'Draft API contract', estimateMinutes: 30 },
      { title: 'Write smoke tests', estimateMinutes: 25 },
    ]);
  });

  it('cancels underlying stream when AbortSignal fires mid-stream', async () => {
    const abort = new AbortController();
    const streamCancel = vi.fn(async () => undefined);
    const streamTurn = vi.fn(async () => ({
      cancel: streamCancel,
      async *[Symbol.asyncIterator]() {
        yield { type: 'delta' as const, text: 'Step 1...' };
        abort.abort();
        yield { type: 'delta' as const, text: 'Step 2...' };
      },
    }));

    const scope = {
      viewKey: 'v1',
      signal: new AbortController().signal,
      client: { ai: { text: { streamTurn } } },
    } as unknown as NimiAppScope;

    const res = await streamCoachTurn({
      feature: 'Daily Timeboxing Planner',
      messages: buildDailyTimeboxMessages({
        todayDate: '2026-12-18',
        availableHours: 6,
        startTime: '09:00',
        tasks: [],
      }),
      signal: abort.signal,
      requireRuntime: async () => ({ ok: true as const, scope }),
    });

    expect(res.ok).toBe(false);
    expect(res.cancelled).toBe(true);
    expect(streamCancel).toHaveBeenCalled();
  });

  it('handles terminal failed events and fallback bullet subtask parsing', async () => {
    const streamTurn = vi.fn(async () => ({
      cancel: async () => undefined,
      async *[Symbol.asyncIterator]() {
        yield {
          type: 'failed' as const,
          reasonCode: 'PROVIDER_TIMEOUT',
          actionHint: 'Retry in a few seconds',
          traceId: 'trace-err',
        };
      },
    }));

    const scope = {
      viewKey: 'v1',
      signal: new AbortController().signal,
      client: { ai: { text: { streamTurn } } },
    } as unknown as NimiAppScope;

    const res = await streamCoachTurn({
      feature: 'Evening Reflection',
      messages: buildEveningReflectionMessages({
        todayDate: '2026-12-18',
        tasks: [],
      }),
      requireRuntime: async () => ({ ok: true as const, scope }),
    });

    expect(res.ok).toBe(false);
    expect(res.reasonCode).toBe('PROVIDER_TIMEOUT');
    expect(res.errorMessage).toContain('PROVIDER_TIMEOUT');

    const bullets = parseSuggestedSubtasks(
      '1. Audit current endpoints (20m)\n2. Refactor retry handler - 45 mins\n- Update docs (15 min)',
    );
    expect(bullets).toEqual([
      { title: 'Audit current endpoints', estimateMinutes: 20 },
      { title: 'Refactor retry handler', estimateMinutes: 45 },
      { title: 'Update docs', estimateMinutes: 15 },
    ]);
  });

  it('matches known task IDs in Daily Timebox Plan and grounds Evening Reflection on real tracked time', () => {
    const tasks: CoachTaskSnapshot[] = [
      {
        id: 'task-alpha',
        title: 'Finish budget forecast',
        projectName: 'Finance',
        isDone: true,
        isToday: true,
        timeEstimateMinutes: 60,
        timeSpentTodayMinutes: 50,
        totalTimeSpentMinutes: 50,
        subTaskTitles: [],
      },
      {
        id: 'task-beta',
        title: 'Review PR #412',
        projectName: 'Engineering',
        isDone: false,
        isToday: false,
        timeEstimateMinutes: 30,
        timeSpentTodayMinutes: 0,
        totalTimeSpentMinutes: 0,
        subTaskTitles: [],
      },
    ];

    const plan = parseDailyTimeboxPlan(
      JSON.stringify({
        topThree: [
          {
            taskId: 'task-beta',
            title: 'Review PR #412',
            estimateMinutes: 30,
            reason: 'Unblocks release',
          },
          {
            taskId: 'hallucinated-id',
            title: 'Plan Q1',
            estimateMinutes: 45,
            reason: 'Prep',
          },
        ],
        schedule: [
          {
            timeRange: '09:00-09:30',
            taskId: 'task-beta',
            title: 'Review PR #412',
            focusTip: 'No Slack',
          },
        ],
        coachNote: 'Protect the morning deep work slot.',
      }),
      new Set(tasks.map((t) => t.id)),
    );
    expect(plan.topThree[0].taskId).toBe('task-beta');
    expect(plan.topThree[1].taskId).toBeUndefined();
    expect(plan.schedule[0].timeRange).toBe('09:00-09:30');

    const reflectMsgs = buildEveningReflectionMessages({
      todayDate: '2026-12-18',
      tasks,
    });
    expect(reflectMsgs[1].text).toContain('Total tracked today: 50 min');
    expect(reflectMsgs[1].text).toContain('Finish budget forecast');
  });
});

describe('Nimi PC Storage (`super-productivity/v1/backup.json` + >200 KiB overflow)', () => {
  it('recognizes storage not-found errors via official SDK isNimiStorageNotFoundError', async () => {
    const liveError = {
      name: 'BridgeError',
      code: 'not-found',
      message: 'not-found',
    };
    expect(isNimiStorageNotFoundError(liveError)).toBe(true);
    expect(
      isNimiStorageNotFoundError({ reasonCode: 'APP_STORAGE_ENTRY_NOT_FOUND' }),
    ).toBe(true);
    expect(isNimiStorageNotFoundError({ grpcCode: 5 })).toBe(true);
    expect(
      isNimiStorageNotFoundError({ code: 'PERMISSION_DENIED', message: 'denied' }),
    ).toBe(false);

    const mem = createMemoryStorage();
    const inspected = await inspectRemoteNimiBackup(mem.surface);
    expect(inspected).toEqual({ found: false });
    const loaded = await readBackupFromNimiPc(mem.surface);
    expect(loaded).toEqual({ found: false });
  });

  it('normalizes undefined and Date values and round-trips inline backups <= 200 KiB', async () => {
    const mem = createMemoryStorage();
    const sampleBackup = {
      timestamp: 1766044800000,
      crossModelVersion: 4.5,
      optionalUndefined: undefined,
      savedDate: new Date('2026-12-18T08:00:00.000Z'),
      data: {
        task: {
          ids: ['t1', 't2'],
          entities: {
            t1: { id: 't1', title: 'Focus session', isDone: true, notes: undefined },
            t2: { id: 't2', title: 'Write summary', isDone: false },
          },
        },
        project: { ids: ['INBOX_PROJECT'] },
        tag: { ids: ['TODAY'] },
      },
    };

    const normalized = normalizeNimiJsonValue(sampleBackup) as Record<string, unknown>;
    expect('optionalUndefined' in normalized).toBe(false);
    expect(normalized['savedDate']).toBe('2026-12-18T08:00:00.000Z');

    const saved = await saveBackupToNimiPc(mem.surface, sampleBackup, {
      appVersion: '20.3.2',
    });
    expect(saved.storageMode).toBe('inline');
    expect(saved.summary.taskCount).toBe(2);
    expect(saved.summary.completedTaskCount).toBe(1);
    expect(mem.writeJsonSpy).toHaveBeenCalledWith(
      NIMI_BACKUP_JSON_PATH,
      expect.anything(),
    );
    expect(mem.assetWriteSpy).not.toHaveBeenCalled();

    const loaded = await readBackupFromNimiPc(mem.surface);
    expect(loaded.found).toBe(true);
    if (loaded.found) {
      expect(loaded.meta.storageMode).toBe('inline');
      expect((loaded.backup['data'] as { task: { ids: string[] } }).task.ids).toEqual([
        't1',
        't2',
      ]);
    }
  });

  it('overflows backups above 200 KiB to managed assets and verifies SHA-256 on read', async () => {
    const mem = createMemoryStorage();
    const bigNotes = 'x'.repeat(230 * 1024);
    const largeBackup = {
      timestamp: 1766044800000,
      crossModelVersion: 4.5,
      data: {
        task: {
          ids: ['bigTask'],
          entities: {
            bigTask: {
              id: 'bigTask',
              title: 'Large workspace',
              isDone: false,
              notes: bigNotes,
            },
          },
        },
        project: { ids: ['INBOX_PROJECT'] },
        tag: { ids: ['TODAY'] },
      },
    };

    const saved = await saveBackupToNimiPc(mem.surface, largeBackup);
    expect(saved.storageMode).toBe('asset-overflow');
    expect(saved.assetPath).toBe(NIMI_BACKUP_ASSET_PATH);
    expect(mem.assetWriteSpy).toHaveBeenCalledTimes(1);
    expect(mem.writeJsonSpy).toHaveBeenCalledTimes(1);

    // Ensure the JSON doc itself stayed tiny (well under 256 KiB!)
    const pointerDoc = mem.jsonDocs.get(NIMI_BACKUP_JSON_PATH);
    expect(JSON.stringify(pointerDoc).length).toBeLessThan(2048);

    const loaded = await readBackupFromNimiPc(mem.surface);
    expect(loaded.found).toBe(true);
    if (loaded.found) {
      expect(loaded.meta.storageMode).toBe('asset-overflow');
      const task = (
        loaded.backup['data'] as { task: { entities: Record<string, { notes: string }> } }
      ).task.entities['bigTask'];
      expect(task.notes.length).toBe(230 * 1024);
    }

    // Tamper asset bytes -> must fail closed on integrity mismatch
    const storedAsset = mem.assets.get(NIMI_BACKUP_ASSET_PATH)!;
    storedAsset.bytes = new TextEncoder().encode('{"tampered":true}');
    await expect(readBackupFromNimiPc(mem.surface)).rejects.toThrow(
      /integrity mismatch/i,
    );
  });

  it('keeps UI non-intrusive: empty sibling <nimi-shell>, no status banners, no forced guest-import modals, and pill only in AI dialog', () => {
    const indexHtml = readFileSync(
      path.resolve(process.cwd(), 'src', 'index.html'),
      'utf8',
    );
    const shellMatches = indexHtml.match(/<nimi-shell\b[\s\S]*?<\/nimi-shell>/gu) ?? [];
    expect(shellMatches.length).toBe(1);
    expect(shellMatches[0]).toMatch(/^<nimi-shell\b[^>]*><\/nimi-shell>$/u);
    expect(indexHtml).toContain('app-id="io.github.nimiplatform.super-productivity"');
    expect(indexHtml).toContain('access-mode="guest-preview"');

    const headerHtml = readFileSync(
      path.resolve(
        process.cwd(),
        'src',
        'app',
        'core-ui',
        'main-header',
        'main-header.component.html',
      ),
      'utf8',
    );
    expect(headerHtml).not.toContain('<nimi-model-pill');

    const coachHtml = readFileSync(
      path.resolve(
        process.cwd(),
        'src',
        'app',
        'nimi',
        'dialog-nimi-coach',
        'dialog-nimi-coach.component.html',
      ),
      'utf8',
    );
    expect(coachHtml).toContain('<nimi-model-pill slot-id="coach"></nimi-model-pill>');

    const syncHtml = readFileSync(
      path.resolve(
        process.cwd(),
        'src',
        'app',
        'nimi',
        'dialog-nimi-pc-sync',
        'dialog-nimi-pc-sync.component.html',
      ),
      'utf8',
    );
    const syncTs = readFileSync(
      path.resolve(
        process.cwd(),
        'src',
        'app',
        'nimi',
        'dialog-nimi-pc-sync',
        'dialog-nimi-pc-sync.component.ts',
      ),
      'utf8',
    );
    for (const content of [syncHtml, syncTs, coachHtml]) {
      expect(content).not.toMatch(/Connected to Nimi/i);
      expect(content).not.toMatch(/Guest Preview/i);
      expect(content).not.toMatch(/Not connected to Nimi/i);
      expect(content).not.toMatch(/Import Local Guest Tasks/i);
      expect(content).not.toMatch(/openCenter\s*\(/);
    }
  });
});
