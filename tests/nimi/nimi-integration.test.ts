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
  checkRemoteNimiBackupWithSessionCache,
  computePrefixedSha256,
  executeCheckRemoteNimiBackup,
  executeRestoreBackupFromNimiPc,
  executeSaveBackupToNimiPc,
  inspectRemoteNimiBackup,
  NIMI_BACKUP_ASSET_PATH,
  NIMI_BACKUP_CONFLICT_PREFIX,
  NIMI_BACKUP_JSON_PATH,
  normalizeNimiJsonValue,
  readBackupFromNimiPc,
  restoreBackupFromNimiPcWithSessionCache,
  saveBackupToNimiPc,
  saveBackupToNimiPcWithSessionCache,
  summarizeBackupTaskConflicts,
  type NimiPcStorageSurface,
  type NimiPcSyncSessionCache,
  type NimiRemoteBackupMeta,
} from '../../src/app/nimi/nimi-pc-sync.core';
import {
  isNimiScopeStale,
  NimiSessionController,
  resolveStableViewKey,
  shouldClearNimiAuthCachesOnScopeClear,
} from '../../src/app/nimi/nimi-session-controller';

const createFakeShell = (
  initialScope: NimiAppScope | null = null,
  initialViewKey: string | null = initialScope?.viewKey ?? null,
  revoked = false,
): {
  shell: NimiShellElement;
  setScope: (scope: NimiAppScope | null) => void;
  setView: (viewKey: string | null, scope?: NimiAppScope | null) => void;
  setSlotState: (slotId: string, state: NimiShellSlotState | null) => void;
  dispatch: (name: string, detail?: unknown) => void;
  openCenter: ReturnType<typeof vi.fn>;
  requireRuntime: ReturnType<typeof vi.fn>;
} => {
  const target = new EventTarget();
  const identitySignal = new AbortController().signal;
  let currentScope = initialScope;
  let currentView: {
    readonly viewKey: string;
    readonly scope: NimiAppScope | null;
  } | null = initialViewKey ? { viewKey: initialViewKey, scope: initialScope } : null;
  const slots = new Map<string, NimiShellSlotState>();
  const openCenter = vi.fn();
  const requireRuntime = vi.fn();

  const shell = {
    get scope() {
      return currentScope;
    },
    get snapshot() {
      return {
        identity: currentView
          ? {
              status: 'signed-in' as const,
              user: null,
              viewKey: 'identity-1',
              signal: identitySignal,
            }
          : { status: 'signed-out' as const },
        runtime: currentScope
          ? { status: 'connected' as const, scope: currentScope }
          : { status: 'disconnected' as const },
        busy: 'none' as const,
        issue: null,
        revoked,
        view: currentView,
      };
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
      currentView = scope ? { viewKey: scope.viewKey, scope } : null;
    },
    setView: (viewKey, scope = currentScope) => {
      currentView = viewKey ? { viewKey, scope } : null;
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

  it('handles revoked access before attach and on state-change while preserving a signed-in account without a view', async () => {
    const fake = createFakeShell(null, null, true);
    const onClearAuthCaches = vi.fn();
    const controller = new NimiSessionController({
      getShell: () => fake.shell,
      waitForShell: async () => null,
      onClearAuthCaches,
    });
    await controller.initPassive();
    expect(controller.state.revokedReason).toBe('revoked');
    expect(controller.state.shellReady).toBe(true);
    expect(onClearAuthCaches).toHaveBeenCalledTimes(1);

    const connected = createFakeShell(createFakeScope('connection-1').scope, 'web-1');
    fake.dispatch('nimi:state-change', { snapshot: connected.shell.snapshot });
    expect(controller.state.viewKey).toBe('web-1');
    expect(controller.state.revokedReason).toBeNull();
    const disconnected = {
      ...connected.shell.snapshot,
      view: null,
      runtime: { status: 'disconnected' },
    };
    fake.dispatch('nimi:state-change', { snapshot: disconnected });
    expect(controller.state.connected).toBe(false);
    expect(controller.state.scope).toBeNull();
    expect(onClearAuthCaches).toHaveBeenCalledTimes(1);
    fake.dispatch('nimi:state-change', { snapshot: { ...disconnected, revoked: true } });
    expect(controller.state.revokedReason).toBe('revoked');
    expect(onClearAuthCaches).toHaveBeenCalledTimes(2);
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
    expect(
      shouldClearNimiAuthCachesOnScopeClear({
        reason: 'session-changed',
      }),
    ).toBe(true);

    controller.dispose();
  });

  it('clears revocation state on explicit signed-out (via state-change or scope-change) and cleans up cross-account viewKey after transient disconnect', async () => {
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

    // Transient disconnect keeps viewKey = 'account-a' and preserves auth caches
    fake.setScope(null);
    fake.dispatch('nimi:scope-change', {
      scope: null,
      viewKey: 'account-a',
      retained: true,
      reason: 'transient-disconnect',
    });
    expect(controller.state.viewKey).toBe('account-a');
    expect(onClearAuthCaches).not.toHaveBeenCalled();

    // Connecting as a different account clears previous account caches cleanly
    fake.setScope(second.scope);
    fake.dispatch('nimi:scope-change', {
      scope: second.scope,
      viewKey: 'account-b',
      retained: false,
      reason: 'connected',
    });
    expect(abortSpy).toHaveBeenCalledWith('account-switched');
    expect(onClearAuthCaches).toHaveBeenCalledTimes(1);
    expect(controller.state.viewKey).toBe('account-b');

    // Revocation followed by nimi:scope-change(reason: 'revoked') preserves specific reasonCode
    fake.setScope(null);
    fake.dispatch('nimi:revoked', { reasonCode: 'RUNTIME_CLIENT_SOURCE_PAUSED' });
    fake.dispatch('nimi:scope-change', {
      scope: null,
      viewKey: null,
      retained: false,
      reason: 'revoked',
    });
    expect(controller.state.revokedReason).toBe('RUNTIME_CLIENT_SOURCE_PAUSED');
    expect(controller.state.viewKey).toBeNull();
    expect(onClearAuthCaches).toHaveBeenCalledTimes(2);

    // Explicit sign-out via nimi:state-change (even when scope/viewKey are already null) clears revocation
    fake.dispatch('nimi:state-change', {
      snapshot: {
        identity: { status: 'signed-out' },
        runtime: { status: 'disconnected', reason: 'signed-out' },
        busy: 'none',
        issue: null,
        revoked: false,
        view: null,
      },
    });
    expect(controller.state.revokedReason).toBeNull();
    expect(controller.state.connected).toBe(false);
    expect(controller.state.viewKey).toBeNull();

    // Verify stale-scope detection blocks cross-account, revoked, disconnected-after-ready, or aborted writes
    expect(
      isNimiScopeStale(
        first.scope,
        { shellReady: true, scope: first.scope, viewKey: 'account-a' },
        'account-a',
      ),
    ).toBe(false);
    expect(
      isNimiScopeStale(
        first.scope,
        { shellReady: false, scope: null, viewKey: null },
        'account-a',
      ),
    ).toBe(false);
    expect(
      isNimiScopeStale(
        first.scope,
        { shellReady: true, scope: null, viewKey: null },
        'account-a',
      ),
    ).toBe(true);
    expect(
      isNimiScopeStale(
        first.scope,
        {
          shellReady: true,
          scope: first.scope,
          viewKey: 'account-a',
          revokedReason: 'RUNTIME_CLIENT_SOURCE_PAUSED',
        },
        'account-a',
      ),
    ).toBe(true);
    expect(
      isNimiScopeStale(
        first.scope,
        { shellReady: true, scope: second.scope, viewKey: 'account-b' },
        'account-a',
      ),
    ).toBe(true);
    first.abortController.abort();
    expect(
      isNimiScopeStale(
        first.scope,
        { scope: first.scope, viewKey: 'account-a' },
        'account-a',
      ),
    ).toBe(true);

    controller.dispose();
  });

  it('preserves stable Hosted Web view.viewKey across connection-1 -> transient disconnect -> connection-2 recovery, succeeds PC sync before & after recovery, and clears caches on web-1-1 -> web-2-1 switch', async () => {
    const mem = createMemoryStorage();
    const conn1 = createFakeScope('connection-1');
    const conn2 = createFakeScope('connection-2');
    const connB = createFakeScope('connection-3');
    (conn1.scope as { client: unknown }).client = { storage: mem.surface };
    (conn2.scope as { client: unknown }).client = { storage: mem.surface };
    (connB.scope as { client: unknown }).client = { storage: mem.surface };

    const fake = createFakeShell(conn1.scope, 'web-1-1');
    const onClearAuthCaches = vi.fn();
    const abortSpy = vi.fn();

    const controller = new NimiSessionController({
      getShell: () => fake.shell,
      waitForShell: async () => fake.shell,
      onClearAuthCaches,
    });
    controller.registerAbortHandler(abortSpy);

    // Passive init & nimi:ready MUST prefer stable view.viewKey ('web-1-1'), not 'connection-1'
    await controller.initPassive();
    expect(resolveStableViewKey(fake.shell, conn1.scope)).toBe('web-1-1');
    expect(controller.state.connected).toBe(true);
    expect(controller.state.viewKey).toBe('web-1-1');
    expect(controller.state.scope).toBe(conn1.scope);

    fake.dispatch('nimi:ready', { shell: fake.shell, snapshot: fake.shell.snapshot });
    expect(controller.state.viewKey).toBe('web-1-1');
    expect(onClearAuthCaches).not.toHaveBeenCalled();

    const sampleBackup = {
      timestamp: 1766044800000,
      crossModelVersion: 4.5,
      data: {
        task: {
          ids: ['t1'],
          entities: { t1: { id: 't1', title: 'Hosted web task', isDone: false } },
        },
        project: { ids: ['INBOX_PROJECT'] },
        tag: { ids: ['TODAY'] },
      },
    };

    // Save & check MUST succeed under Hosted Web distinct (connection-1 vs web-1-1)
    const onSaved = vi.fn();
    const onChecked = vi.fn();
    const saveBefore = await executeSaveBackupToNimiPc({
      requireRuntime: async () => ({ ok: true as const, scope: conn1.scope }),
      getShell: () => fake.shell,
      getSessionState: () => controller.state,
      loadCompleteBackup: async () => sampleBackup,
      appVersion: '20.3.2',
      onSaved,
    });
    expect(saveBefore.ok).toBe(true);
    expect(saveBefore.connectionRequired).toBeUndefined();
    expect(onSaved).toHaveBeenCalledTimes(1);

    const checkBefore = await executeCheckRemoteNimiBackup({
      requireRuntime: async () => ({ ok: true as const, scope: conn1.scope }),
      getShell: () => fake.shell,
      getSessionState: () => controller.state,
      onChecked,
    });
    expect(checkBefore.ok).toBe(true);
    expect(checkBefore.remoteFound).toBe(true);
    expect(onChecked).toHaveBeenCalledTimes(1);

    // Transient disconnect on Hosted Web (connection-1 aborted, view stays web-1-1)
    conn1.abortController.abort('transient-disconnect');
    fake.setScope(null);
    fake.setView('web-1-1', null);
    fake.dispatch('nimi:disconnected', { manual: false, retained: true });
    fake.dispatch('nimi:scope-change', {
      scope: null,
      viewKey: 'web-1-1',
      retained: true,
      reason: 'transient-disconnect',
    });
    expect(abortSpy).toHaveBeenCalledWith('transient-disconnect');
    expect(onClearAuthCaches).not.toHaveBeenCalled();
    expect(controller.state.connected).toBe(false);
    expect(controller.state.viewKey).toBe('web-1-1');

    // Recovery reconnect with NEW per-connection scope.viewKey ('connection-2') and SAME 'web-1-1'
    // (also verify omitting detail.viewKey still resolves stable view.viewKey from shell.snapshot)
    fake.setScope(conn2.scope);
    fake.setView('web-1-1', conn2.scope);
    fake.dispatch('nimi:scope-change', {
      scope: conn2.scope,
      retained: true,
      reason: 'connected',
    });
    expect(controller.state.connected).toBe(true);
    expect(controller.state.viewKey).toBe('web-1-1');
    expect(controller.state.scope).toBe(conn2.scope);
    expect(onClearAuthCaches).not.toHaveBeenCalled();

    // Explicit nimi:scope-change with detail.viewKey: 'web-1-1' stays stable with zero cache wipes
    fake.dispatch('nimi:scope-change', {
      scope: conn2.scope,
      viewKey: 'web-1-1',
      retained: true,
      reason: 'connected',
    });
    expect(controller.state.viewKey).toBe('web-1-1');
    expect(onClearAuthCaches).not.toHaveBeenCalled();

    // Old pre-disconnect connection-1 scope MUST be detected as stale, while connection-2 is valid
    expect(isNimiScopeStale(conn1.scope, controller.state, 'web-1-1')).toBe(true);
    expect(isNimiScopeStale(conn2.scope, controller.state, 'web-1-1')).toBe(false);

    // Check, save, and restore MUST succeed after recovery on connection-2 + web-1-1
    const checkAfter = await executeCheckRemoteNimiBackup({
      requireRuntime: async () => ({ ok: true as const, scope: conn2.scope }),
      getShell: () => fake.shell,
      getSessionState: () => controller.state,
      onChecked,
    });
    expect(checkAfter.ok).toBe(true);
    expect(checkAfter.remoteFound).toBe(true);
    expect(onChecked).toHaveBeenCalledTimes(2);

    const saveAfter = await executeSaveBackupToNimiPc({
      requireRuntime: async () => ({ ok: true as const, scope: conn2.scope }),
      getShell: () => fake.shell,
      getSessionState: () => controller.state,
      loadCompleteBackup: async () => sampleBackup,
      appVersion: '20.3.2',
      onSaved,
    });
    expect(saveAfter.ok).toBe(true);
    expect(onSaved).toHaveBeenCalledTimes(2);

    const importSpy = vi.fn(async () => undefined);
    const onRestored = vi.fn();
    const restoreAfter = await executeRestoreBackupFromNimiPc({
      requireRuntime: async () => ({ ok: true as const, scope: conn2.scope }),
      getShell: () => fake.shell,
      getSessionState: () => controller.state,
      importCompleteBackup: importSpy,
      onRestored,
    });
    expect(restoreAfter.ok).toBe(true);
    expect(restoreAfter.remoteFound).toBe(true);
    expect(importSpy).toHaveBeenCalledTimes(1);
    expect(onRestored).toHaveBeenCalledTimes(1);

    // Genuine cross-account switch (web-1-1 -> web-2-1) MUST abort & clear caches AND fail-close stale writes
    const importStaleSpy = vi.fn(async () => undefined);
    const staleRestore = await executeRestoreBackupFromNimiPc({
      requireRuntime: async () => ({ ok: true as const, scope: conn2.scope }),
      getShell: () => fake.shell,
      getSessionState: () => {
        // Simulate cross-account switch completing while remote read was in flight
        if (controller.state.viewKey === 'web-1-1') {
          fake.setScope(connB.scope);
          fake.setView('web-2-1', connB.scope);
          fake.dispatch('nimi:scope-change', {
            scope: connB.scope,
            viewKey: 'web-2-1',
            retained: false,
            reason: 'connected',
          });
        }
        return controller.state;
      },
      importCompleteBackup: importStaleSpy,
    });
    expect(staleRestore.ok).toBe(false);
    expect(staleRestore.connectionRequired).toBe(true);
    expect(importStaleSpy).not.toHaveBeenCalled();
    expect(abortSpy).toHaveBeenCalledWith('account-switched');
    expect(onClearAuthCaches).toHaveBeenCalledTimes(1);
    expect(controller.state.viewKey).toBe('web-2-1');
    expect(controller.state.scope).toBe(connB.scope);

    controller.dispose();
  });

  it('handles un-upgraded <nimi-shell> element where shell.scope is undefined before upgrade', async () => {
    const target = new EventTarget();
    const unupgradedShell = {
      scope: undefined,
      snapshot: undefined,
      addEventListener: target.addEventListener.bind(target),
      removeEventListener: target.removeEventListener.bind(target),
    } as unknown as NimiShellElement;

    const controller = new NimiSessionController({
      getShell: () => unupgradedShell,
      waitForShell: async () => unupgradedShell,
    });

    const state = await controller.initPassive();
    expect(state.connected).toBe(false);
    expect(state.scope).toBeNull();
    expect(state.viewKey).toBeNull();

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

  it('cancels AI stream cleanly when scope.signal aborts on transient disconnect without erroring', async () => {
    const scopeAbort = new AbortController();
    const streamCancel = vi.fn(async () => undefined);
    const streamTurn = vi.fn(async () => ({
      cancel: streamCancel,
      async *[Symbol.asyncIterator]() {
        yield { type: 'delta' as const, text: '{"subtasks":[{"title":"Draft' };
        scopeAbort.abort('transient-disconnect');
        yield { type: 'delta' as const, text: ' spec","estimateMinutes":20}]}' };
      },
    }));

    const scope = {
      viewKey: 'v1',
      signal: scopeAbort.signal,
      client: { ai: { text: { streamTurn } } },
    } as unknown as NimiAppScope;

    const res = await streamCoachTurn({
      feature: 'AI Task Breakdown',
      messages: buildTaskBreakdownMessages({ taskTitle: 'Refactor sync queue' }),
      requireRuntime: async () => ({ ok: true as const, scope }),
    });

    expect(res.ok).toBe(false);
    expect(res.cancelled).toBe(true);
    expect(res.errorMessage).toBeUndefined();
    expect(streamCancel).toHaveBeenCalled();
  });

  it('immediately cancels hung AI task suggestions on disconnect/revocation without hanging or emitting post-abort deltas', async () => {
    const scopeAbort = new AbortController();
    let resolveLateStream!: (stream: {
      cancel: () => Promise<void>;
      [Symbol.asyncIterator]: () => AsyncIterator<never>;
    }) => void;
    const lateCancel = vi.fn(async () => undefined);
    const streamTurn = vi.fn(
      () =>
        new Promise<{
          cancel: () => Promise<void>;
          [Symbol.asyncIterator]: () => AsyncIterator<never>;
        }>((resolve) => {
          resolveLateStream = resolve;
        }),
    );

    const scope = {
      viewKey: 'connection-1',
      signal: scopeAbort.signal,
      client: { ai: { text: { streamTurn } } },
    } as unknown as NimiAppScope;

    const deltas: string[] = [];
    const pendingTurn = streamCoachTurn({
      feature: 'AI Task Breakdown',
      messages: buildTaskBreakdownMessages({ taskTitle: 'Ship release' }),
      requireRuntime: async () => ({ ok: true as const, scope }),
      onDelta: (d) => deltas.push(d),
    });

    // Wait a tick for streamTurn to be invoked, then revoke/disconnect while streamTurn is still hung
    await Promise.resolve();
    scopeAbort.abort('revoked');

    const res = await pendingTurn;
    expect(res.ok).toBe(false);
    expect(res.cancelled).toBe(true);
    expect(res.cancelReason).toBe('revoked');
    expect(deltas).toHaveLength(0);

    // When the stalled streamTurn promise eventually settles, it must be cancelled immediately
    resolveLateStream({
      cancel: lateCancel,
      [Symbol.asyncIterator]: () => ({
        next: async () => ({ done: true as const, value: undefined as never }),
      }),
    });
    await Promise.resolve();
    expect(lateCancel).toHaveBeenCalledTimes(1);

    // Also test stalling mid-stream iterator cancelled via caller signal (session abort handler)
    const callerAbort = new AbortController();
    const midStreamCancel = vi.fn(async () => undefined);
    let step = 0;
    const stallingStreamTurn = vi.fn(async () => ({
      cancel: midStreamCancel,
      [Symbol.asyncIterator]: () => ({
        next: () => {
          if (step === 0) {
            step += 1;
            return Promise.resolve({
              done: false as const,
              value: { type: 'delta' as const, text: '{"subtasks":[' },
            });
          }
          // Stall indefinitely until aborted
          return new Promise<IteratorResult<{ type: 'delta'; text: string }>>(() => {});
        },
      }),
    }));
    const scope2 = {
      viewKey: 'connection-2',
      signal: new AbortController().signal,
      client: { ai: { text: { streamTurn: stallingStreamTurn } } },
    } as unknown as NimiAppScope;

    const midDeltas: string[] = [];
    const midPromise = streamCoachTurn({
      feature: 'AI Task Breakdown',
      messages: buildTaskBreakdownMessages({ taskTitle: 'Refactor' }),
      signal: callerAbort.signal,
      requireRuntime: async () => ({ ok: true as const, scope: scope2 }),
      onDelta: (d) => {
        midDeltas.push(d);
        callerAbort.abort('transient-disconnect');
      },
    });
    const midRes = await midPromise;
    expect(midRes.ok).toBe(false);
    expect(midRes.cancelled).toBe(true);
    expect(midRes.cancelReason).toBe('transient-disconnect');
    expect(midDeltas).toEqual(['{"subtasks":[']);
    expect(midStreamCancel).toHaveBeenCalledTimes(1);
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

  it('detects cross-device same-task backup conflicts without silent overwrite and preserves remote copy on explicit forceOverwrite recovery', async () => {
    const mem = createMemoryStorage();
    const connA = createFakeScope('connection-1');
    (connA.scope as { client: unknown }).client = { storage: mem.surface };
    const fake = createFakeShell(connA.scope, 'web-1-1');
    const controller = new NimiSessionController({
      getShell: () => fake.shell,
      waitForShell: async () => fake.shell,
    });
    await controller.initPassive();

    const baseBackup = {
      timestamp: 1766044800000,
      crossModelVersion: 4.5,
      data: {
        task: {
          ids: ['tShared'],
          entities: {
            tShared: { id: 'tShared', title: 'Write launch notes', isDone: false },
          },
        },
        project: { ids: ['INBOX_PROJECT'] },
        tag: { ids: ['TODAY'] },
      },
    };
    const deviceBSaved = {
      ...baseBackup,
      timestamp: 1766044900000,
      data: {
        ...baseBackup.data,
        task: {
          ids: ['tShared', 'tRemoteOnly'],
          entities: {
            tShared: {
              id: 'tShared',
              title: 'Write launch notes (Device B)',
              isDone: true,
            },
            tRemoteOnly: {
              id: 'tRemoteOnly',
              title: 'Device B follow-up',
              isDone: false,
            },
          },
        },
      },
    };
    const deviceALocal = {
      ...baseBackup,
      timestamp: 1766044950000,
      data: {
        ...baseBackup.data,
        task: {
          ids: ['tShared', 'tLocalOnly'],
          entities: {
            tShared: {
              id: 'tShared',
              title: 'Write launch notes (Device A)',
              isDone: false,
            },
            tLocalOnly: {
              id: 'tLocalOnly',
              title: 'Device A task',
              isDone: false,
            },
          },
        },
      },
    };

    const diff = summarizeBackupTaskConflicts(deviceALocal, deviceBSaved);
    expect(diff.sameTaskConflictCount).toBe(1);
    expect(diff.conflictingTaskTitles).toEqual(['Write launch notes (Device A)']);
    expect(diff.localOnlyTaskCount).toBe(1);
    expect(diff.remoteOnlyTaskCount).toBe(1);

    // 1. Device A saves base v1
    const saveV1 = await executeSaveBackupToNimiPc({
      requireRuntime: async () => ({ ok: true as const, scope: connA.scope }),
      getShell: () => fake.shell,
      getSessionState: () => controller.state,
      loadCompleteBackup: async () => baseBackup,
      expectedRemoteSha256: null,
    });
    expect(saveV1.ok).toBe(true);
    const v1Sha = saveV1.meta!.sha256;

    // 2. Device B updates the same task on Nimi PC -> remote sha changes
    const bMeta = await saveBackupToNimiPc(mem.surface, deviceBSaved);
    expect(bMeta.sha256).not.toBe(v1Sha);

    // 3. Device A tries to save with stale expectedRemoteSha256=v1Sha -> MUST fail closed with conflict!
    const onConflict = vi.fn();
    const conflictRes = await executeSaveBackupToNimiPc({
      requireRuntime: async () => ({ ok: true as const, scope: connA.scope }),
      getShell: () => fake.shell,
      getSessionState: () => controller.state,
      loadCompleteBackup: async () => deviceALocal,
      expectedRemoteSha256: v1Sha,
      onConflict,
    });
    expect(conflictRes.ok).toBe(false);
    expect(conflictRes.conflict).toBe(true);
    expect(conflictRes.conflictSummary?.sameTaskConflictCount).toBe(1);
    expect(onConflict).toHaveBeenCalledTimes(1);

    // Device B's remote backup MUST still be intact!
    const remoteBeforeResolve = await readBackupFromNimiPc(mem.surface);
    expect(remoteBeforeResolve.found).toBe(true);
    if (remoteBeforeResolve.found) {
      expect(remoteBeforeResolve.meta.sha256).toBe(bMeta.sha256);
    }

    // 4. Device A explicitly resolves via forceOverwrite -> preserves Device B copy under conflicts/ before saving A!
    const forcedRes = await executeSaveBackupToNimiPc({
      requireRuntime: async () => ({ ok: true as const, scope: connA.scope }),
      getShell: () => fake.shell,
      getSessionState: () => controller.state,
      loadCompleteBackup: async () => deviceALocal,
      expectedRemoteSha256: bMeta.sha256,
      forceOverwrite: true,
    });
    expect(forcedRes.ok).toBe(true);
    expect(forcedRes.conflictCopyPath).toBeDefined();
    expect(forcedRes.conflictCopyPath?.startsWith(NIMI_BACKUP_CONFLICT_PREFIX)).toBe(
      true,
    );

    // Preserved conflict copy contains Device B's full backup!
    const preservedEntry = mem.assets.get(forcedRes.conflictCopyPath!);
    expect(preservedEntry).toBeDefined();
    const preservedJson = JSON.parse(new TextDecoder().decode(preservedEntry!.bytes)) as {
      data: { task: { entities: Record<string, { title: string }> } };
    };
    expect(preservedJson.data.task.entities['tShared'].title).toBe(
      'Write launch notes (Device B)',
    );

    // Active remote backup now holds Device A's backup
    const remoteAfterResolve = await readBackupFromNimiPc(mem.surface);
    expect(remoteAfterResolve.found).toBe(true);
    if (remoteAfterResolve.found) {
      const activeTasks = (
        remoteAfterResolve.backup['data'] as {
          task: { entities: Record<string, { title: string }> };
        }
      ).task.entities;
      expect(activeTasks['tShared'].title).toBe('Write launch notes (Device A)');
    }

    // 5. Verify manual-disconnect via nimi:state-change clears caches & viewKey
    const onClear = vi.fn();
    const c2 = new NimiSessionController({
      getShell: () => fake.shell,
      waitForShell: async () => fake.shell,
      onClearAuthCaches: onClear,
    });
    await c2.initPassive();
    expect(c2.state.viewKey).toBe('web-1-1');
    fake.dispatch('nimi:state-change', {
      snapshot: {
        identity: {
          status: 'signed-in',
          user: null,
          viewKey: 'identity-1',
          signal: new AbortController().signal,
        },
        runtime: { status: 'disconnected', reason: 'manual-disconnect' },
        busy: 'none',
        issue: null,
        revoked: false,
        view: null,
      },
    });
    expect(c2.state.connected).toBe(false);
    expect(c2.state.viewKey).toBeNull();
    expect(onClear).toHaveBeenCalledTimes(1);

    c2.dispose();
    controller.dispose();
  });

  it('never bypasses conflict gate after Cancel or Check Remote until explicit forceOverwrite or Restore', async () => {
    const mem = createMemoryStorage();
    const connA = createFakeScope('connection-1');
    (connA.scope as { client: unknown }).client = { storage: mem.surface };
    const fake = createFakeShell(connA.scope, 'web-1-1');

    let remoteBackupChecked = false;
    let remoteBackupMeta: NimiRemoteBackupMeta | null = null;
    let lastConfirmedSyncAt: string | null = null;
    let lastSyncedRemoteSha256: string | null = null;

    const sessionCache: NimiPcSyncSessionCache = {
      getLastSyncedRemoteSha256: () => lastSyncedRemoteSha256,
      setRemoteBackupChecked: (checked) => {
        remoteBackupChecked = checked;
      },
      setRemoteBackupMeta: (meta) => {
        remoteBackupMeta = meta;
      },
      setLastConfirmedSyncAt: (iso) => {
        lastConfirmedSyncAt = iso;
      },
      setLastSyncedRemoteSha256: (sha) => {
        lastSyncedRemoteSha256 = sha;
      },
    };
    const clearCaches = (): void => {
      remoteBackupChecked = false;
      remoteBackupMeta = null;
      lastConfirmedSyncAt = null;
      lastSyncedRemoteSha256 = null;
    };

    const controller = new NimiSessionController({
      getShell: () => fake.shell,
      waitForShell: async () => fake.shell,
      onClearAuthCaches: clearCaches,
    });
    await controller.initPassive();

    const makeBackup = (title: string, timestamp: number): Record<string, unknown> => ({
      timestamp,
      crossModelVersion: 4.5,
      data: {
        task: {
          ids: ['tShared'],
          entities: {
            tShared: { id: 'tShared', title, isDone: false },
          },
        },
        project: { ids: ['INBOX_PROJECT'] },
        tag: { ids: ['TODAY'] },
      },
    });

    const baseV1 = makeBackup('Task v1 (Device A)', 1766044800000);
    const deviceBV2 = makeBackup('Task v2 (Device B)', 1766044900000);
    const deviceALocal = makeBackup('Task v2-local (Device A)', 1766044950000);
    const deviceBV3 = makeBackup('Task v3 (Device B)', 1766045000000);
    const deviceALocalAfterRestore = makeBackup('Task v4 (Device A)', 1766045100000);

    const runtimeDeps = {
      requireRuntime: async () => ({ ok: true as const, scope: connA.scope }),
      getShell: () => fake.shell,
      getSessionState: () => controller.state,
    };

    // 1. Device A saves v1 cleanly when remote is empty -> records lastSyncedRemoteSha256 = v1Sha
    const save1 = await saveBackupToNimiPcWithSessionCache(sessionCache, {
      ...runtimeDeps,
      loadCompleteBackup: async () => baseV1,
    });
    expect(save1.ok).toBe(true);
    const v1Sha = save1.meta!.sha256;
    expect(lastSyncedRemoteSha256).toBe(v1Sha);
    expect(lastConfirmedSyncAt).toBe(save1.meta!.savedAt);

    // 2. Device B writes newer backup v2 to Nimi PC
    const bMeta = await saveBackupToNimiPc(mem.surface, deviceBV2);
    expect(bMeta.sha256).not.toBe(v1Sha);

    // 3. Device A clicks Save -> Conflict detected! remoteBackupMeta updates for UI,
    //    but lastSyncedRemoteSha256 MUST stay at v1Sha (NOT overwritten by bMeta.sha256).
    const firstConflict = await saveBackupToNimiPcWithSessionCache(sessionCache, {
      ...runtimeDeps,
      loadCompleteBackup: async () => deviceALocal,
    });
    expect(firstConflict.ok).toBe(false);
    expect(firstConflict.conflict).toBe(true);
    expect(remoteBackupChecked).toBe(true);
    expect(remoteBackupMeta?.sha256).toBe(bMeta.sha256);
    expect(lastSyncedRemoteSha256).toBe(v1Sha);

    // 4. User clicks Cancel, then clicks Save AGAIN -> Conflict MUST STILL be detected!
    const afterCancelConflict = await saveBackupToNimiPcWithSessionCache(sessionCache, {
      ...runtimeDeps,
      loadCompleteBackup: async () => deviceALocal,
    });
    expect(afterCancelConflict.ok).toBe(false);
    expect(afterCancelConflict.conflict).toBe(true);
    expect(lastSyncedRemoteSha256).toBe(v1Sha);

    // 5. User clicks Check Remote, then clicks Save -> Conflict MUST STILL be detected!
    const checked = await checkRemoteNimiBackupWithSessionCache(
      sessionCache,
      runtimeDeps,
    );
    expect(checked.ok).toBe(true);
    expect(checked.remoteFound).toBe(true);
    expect(remoteBackupMeta?.sha256).toBe(bMeta.sha256);
    expect(lastSyncedRemoteSha256).toBe(v1Sha);

    const afterCheckConflict = await saveBackupToNimiPcWithSessionCache(sessionCache, {
      ...runtimeDeps,
      loadCompleteBackup: async () => deviceALocal,
    });
    expect(afterCheckConflict.ok).toBe(false);
    expect(afterCheckConflict.conflict).toBe(true);

    // Device B's remote backup MUST still be completely untouched
    const stillDeviceB = await readBackupFromNimiPc(mem.surface);
    expect(stillDeviceB.found).toBe(true);
    if (stillDeviceB.found) {
      expect(stillDeviceB.meta.sha256).toBe(bMeta.sha256);
    }

    // 6. Fresh session (never synced/restored -> lastSyncedRemoteSha256 === null) that runs
    //    Check Remote first MUST STILL trigger conflict against existing remote backup!
    clearCaches();
    expect(lastSyncedRemoteSha256).toBeNull();
    await checkRemoteNimiBackupWithSessionCache(sessionCache, runtimeDeps);
    expect(remoteBackupChecked).toBe(true);
    expect(remoteBackupMeta?.sha256).toBe(bMeta.sha256);
    expect(lastSyncedRemoteSha256).toBeNull();

    const freshSessionConflict = await saveBackupToNimiPcWithSessionCache(sessionCache, {
      ...runtimeDeps,
      loadCompleteBackup: async () => deviceALocal,
    });
    expect(freshSessionConflict.ok).toBe(false);
    expect(freshSessionConflict.conflict).toBe(true);

    // 7. User explicitly confirms overwrite (forceOverwrite: true) -> preserves Device B conflict copy
    //    and advances lastSyncedRemoteSha256 to Device A's saved SHA.
    const forced = await saveBackupToNimiPcWithSessionCache(sessionCache, {
      ...runtimeDeps,
      loadCompleteBackup: async () => deviceALocal,
      forceOverwrite: true,
    });
    expect(forced.ok).toBe(true);
    expect(forced.conflictCopyPath?.startsWith(NIMI_BACKUP_CONFLICT_PREFIX)).toBe(true);
    expect(mem.assets.has(forced.conflictCopyPath!)).toBe(true);
    expect(lastSyncedRemoteSha256).toBe(forced.meta!.sha256);

    // 8. Device B writes v3 -> Device A restores v3 -> lastSyncedRemoteSha256 updates to v3Sha ->
    //    subsequent Save from Device A succeeds cleanly without false conflict.
    const bV3Meta = await saveBackupToNimiPc(mem.surface, deviceBV3);
    const importSpy = vi.fn(async () => undefined);
    const restored = await restoreBackupFromNimiPcWithSessionCache(sessionCache, {
      ...runtimeDeps,
      importCompleteBackup: importSpy,
    });
    expect(restored.ok).toBe(true);
    expect(importSpy).toHaveBeenCalledTimes(1);
    expect(lastSyncedRemoteSha256).toBe(bV3Meta.sha256);

    const saveAfterRestore = await saveBackupToNimiPcWithSessionCache(sessionCache, {
      ...runtimeDeps,
      loadCompleteBackup: async () => deviceALocalAfterRestore,
    });
    expect(saveAfterRestore.ok).toBe(true);
    expect(saveAfterRestore.conflict).toBeUndefined();
    expect(lastSyncedRemoteSha256).toBe(saveAfterRestore.meta!.sha256);

    // 9. Explicit sign-out clears lastSyncedRemoteSha256 via clearAuthenticatedCaches
    fake.setScope(null);
    fake.dispatch('nimi:scope-change', {
      scope: null,
      viewKey: null,
      retained: false,
      reason: 'signed-out',
    });
    expect(lastSyncedRemoteSha256).toBeNull();
    expect(remoteBackupMeta).toBeNull();
    expect(remoteBackupChecked).toBe(false);

    controller.dispose();
  });

  it('never falls back to ephemeral scope.viewKey when snapshot.view is null, revoked, or superseded, and aborts sync I/O fail-closed', async () => {
    const mem = createMemoryStorage();
    const staleConn = createFakeScope('connection-stale-1');
    const activeConn = createFakeScope('connection-active-2');
    (staleConn.scope as { client: unknown }).client = { storage: mem.surface };
    (activeConn.scope as { client: unknown }).client = { storage: mem.surface };

    const readJsonSpy = vi.spyOn(mem.surface, 'readJson');

    // 1. Null shell -> returns null (never ephemeral scope.viewKey)
    expect(resolveStableViewKey(null, staleConn.scope)).toBeNull();
    expect(resolveStableViewKey(undefined, staleConn.scope)).toBeNull();

    // 2. snapshot.view is null (revoked: false) -> returns null
    const nullViewShell = createFakeShell(null, null, false);
    expect(resolveStableViewKey(nullViewShell.shell, staleConn.scope)).toBeNull();

    // 3. snapshot.revoked === true -> returns null
    const revokedShell = createFakeShell(staleConn.scope, 'web-1-1', true);
    expect(resolveStableViewKey(revokedShell.shell, staleConn.scope)).toBeNull();

    // 4. snapshot.view is superseded (snapshot.view.scope !== staleConn.scope, revoked: false) -> returns null
    const activeShell = createFakeShell(activeConn.scope, 'web-1-1', false);
    expect(resolveStableViewKey(activeShell.shell, activeConn.scope)).toBe('web-1-1');
    expect(resolveStableViewKey(activeShell.shell, staleConn.scope)).toBeNull();

    // 5. All three sync operations abort fail-closed with ZERO storage I/O for a superseded scope
    const controller = new NimiSessionController({
      getShell: () => activeShell.shell,
      waitForShell: async () => activeShell.shell,
    });
    await controller.initPassive();

    const staleCheck = await executeCheckRemoteNimiBackup({
      requireRuntime: async () => ({ ok: true as const, scope: staleConn.scope }),
      getShell: () => activeShell.shell,
      getSessionState: () => controller.state,
    });
    const staleSave = await executeSaveBackupToNimiPc({
      requireRuntime: async () => ({ ok: true as const, scope: staleConn.scope }),
      getShell: () => activeShell.shell,
      getSessionState: () => controller.state,
      loadCompleteBackup: async () => ({ data: {} }),
    });
    const staleRestore = await executeRestoreBackupFromNimiPc({
      requireRuntime: async () => ({ ok: true as const, scope: staleConn.scope }),
      getShell: () => activeShell.shell,
      getSessionState: () => controller.state,
      importCompleteBackup: async () => undefined,
    });

    expect(staleCheck).toEqual({ ok: false, connectionRequired: true });
    expect(staleSave).toEqual({ ok: false, connectionRequired: true });
    expect(staleRestore).toEqual({ ok: false, connectionRequired: true });
    expect(readJsonSpy).not.toHaveBeenCalled();
    expect(mem.writeJsonSpy).not.toHaveBeenCalled();
    expect(mem.assetWriteSpy).not.toHaveBeenCalled();

    controller.dispose();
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
