import {
  isNimiSlotReady,
  type NimiAppScope,
  type NimiAppSessionSnapshot,
  type NimiScopeChangeReason,
  type NimiShellElement,
  type NimiShellSlotState,
} from '@nimiplatform/app-shell';
import { NIMI_COACH_SLOT_ID } from './nimi-env';

export interface NimiSessionState {
  readonly shellReady: boolean;
  readonly connected: boolean;
  readonly viewKey: string | null;
  readonly scope: NimiAppScope | null;
  readonly coachSlotReady: boolean;
  readonly revokedReason: string | null;
}

export interface NimiScopeChangeMeta {
  readonly retained?: boolean;
  readonly reason?: NimiScopeChangeReason;
}

export interface NimiSessionControllerDeps {
  readonly getShell: () => NimiShellElement | null;
  readonly waitForShell: () => Promise<NimiShellElement | null>;
  readonly coachSlotId?: string;
  readonly onClearAuthCaches?: () => void;
  readonly onAbortActiveWork?: (reason: string) => void;
  readonly onStateChange?: (state: NimiSessionState) => void;
}

/**
 * Determines whether a `nimi:scope-change` transition to `scope: null` represents
 * an explicit sign-out, revocation, or manual disconnect (where private in-memory
 * Nimi PC metadata caches must be cleared) versus a transient disconnect (where
 * only in-flight AI streams should be aborted and workspace/cached state retained).
 */
export const shouldClearNimiAuthCachesOnScopeClear = (
  detail?: NimiScopeChangeMeta,
): boolean => {
  if (detail?.retained === true || detail?.reason === 'transient-disconnect') {
    return false;
  }
  return (
    detail?.retained === false ||
    detail?.reason === 'signed-out' ||
    detail?.reason === 'revoked' ||
    detail?.reason === 'manual-disconnect' ||
    detail?.reason === 'session-changed'
  );
};

/**
 * Resolves the stable view key for an active or retained Nimi session.
 *
 * On Hosted Web, `scope.viewKey` is per-connection (`connection-1` -> `connection-2`
 * across reconnects), while `detail.viewKey` and `shell.snapshot.view.viewKey`
 * carry the stable view key (`web-1-1`). Never fall back to ephemeral `scope.viewKey`:
 * if `snapshot.view` is `null`, revoked, or holds a superseded scope, fail closed
 * with `null`.
 */
export const resolveStableViewKey = (
  shell: Pick<NimiShellElement, 'snapshot'> | null | undefined,
  scope: Pick<NimiAppScope, 'viewKey'> | null | undefined,
  explicitViewKey?: string | null,
): string | null => {
  if (explicitViewKey != null) {
    return explicitViewKey;
  }
  const snapshot = shell?.snapshot;
  if (!snapshot || snapshot.revoked || !snapshot.view) {
    return null;
  }
  if (scope != null && snapshot.view.scope !== scope) {
    return null;
  }
  return snapshot.view.viewKey ?? null;
};

export interface NimiScopeStalenessState {
  readonly shellReady?: boolean;
  readonly scope: Pick<NimiAppScope, 'viewKey'> | null;
  readonly viewKey: string | null;
  readonly revokedReason?: string | null;
}

/**
 * Returns true if a captured scope is no longer valid for writing back
 * account-scoped metadata or importing account-scoped remote state.
 *
 * Compares connection scopes against connection scopes (`activeState.scope`) and
 * stable view keys against stable view keys (`activeState.viewKey`), so Hosted
 * Web's distinct `scope.viewKey` (`connection-N`) vs `view.viewKey` (`web-1-1`)
 * namespaces never false-positive while genuine disconnects, revocations, or
 * cross-account switches always fail closed.
 */
export const isNimiScopeStale = (
  scope: Pick<NimiAppScope, 'signal' | 'viewKey'>,
  activeState: NimiScopeStalenessState,
  capturedStableViewKey?: string | null,
): boolean => {
  if (scope.signal.aborted) {
    return true;
  }
  if (activeState.revokedReason) {
    return true;
  }
  if (activeState.shellReady === true && activeState.scope === null) {
    return true;
  }
  if (
    activeState.scope !== null &&
    activeState.scope !== scope &&
    activeState.scope.viewKey !== scope.viewKey
  ) {
    return true;
  }
  if (
    capturedStableViewKey !== undefined &&
    capturedStableViewKey !== null &&
    activeState.viewKey !== null &&
    activeState.viewKey !== capturedStableViewKey
  ) {
    return true;
  }
  return false;
};

/**
 * Passive Nimi shell lifecycle controller for guest-preview apps.
 *
 * - Observes existing `<nimi-shell>` scope passively on startup (NEVER triggers
 *   `requireNimiRuntime({ silent: false })` or opens Nimi Center on boot).
 * - On transient disconnects (`retained: true` or `reason: 'transient-disconnect'`),
 *   ONLY aborts in-flight AI streams and preserves workspace and cached metadata.
 * - Clears private in-memory Nimi PC backup metadata caches ONLY on explicit
 *   sign-out, revocation, manual disconnect, or account switch (`viewKey` change).
 *   Never clears local Super Productivity tasks, projects, or timeboxes.
 */
export class NimiSessionController {
  private _state: NimiSessionState = {
    shellReady: false,
    connected: false,
    viewKey: null,
    scope: null,
    coachSlotReady: false,
    revokedReason: null,
  };
  private _shell: NimiShellElement | null = null;
  private _disposed = false;
  private _cleanupListeners: (() => void) | null = null;
  private readonly _abortHandlers = new Set<(reason: string) => void>();
  private readonly _coachSlotId: string;

  constructor(private readonly _deps: NimiSessionControllerDeps) {
    this._coachSlotId = _deps.coachSlotId ?? NIMI_COACH_SLOT_ID;
  }

  get state(): NimiSessionState {
    return this._state;
  }

  registerAbortHandler(handler: (reason: string) => void): () => void {
    this._abortHandlers.add(handler);
    return () => {
      this._abortHandlers.delete(handler);
    };
  }

  async initPassive(): Promise<NimiSessionState> {
    if (this._disposed) {
      return this._state;
    }
    const immediate = this._deps.getShell();
    if (immediate) {
      this._attachShell(immediate);
      return this._state;
    }
    const waited = await this._deps.waitForShell();
    if (!this._disposed && waited) {
      this._attachShell(waited);
    }
    return this._state;
  }

  dispose(): void {
    this._disposed = true;
    this._cleanupListeners?.();
    this._cleanupListeners = null;
    this._abortAll('session-disposed');
    this._abortHandlers.clear();
  }

  private _attachShell(shell: NimiShellElement): void {
    const onReady = (): void => {
      const snapshot = shell.snapshot;
      if (snapshot?.revoked) {
        this._handleRevoked(
          this._state.revokedReason ?? snapshot.issue?.reasonCode ?? 'revoked',
        );
        return;
      }
      const view = snapshot?.view;
      this._applyScope(shell, view?.scope, view?.viewKey ?? null);
    };
    if (this._shell === shell) {
      onReady();
      return;
    }
    this._cleanupListeners?.();
    this._shell = shell;

    const onScopeChange = (ev: Event): void => {
      const detail = (
        ev as CustomEvent<{
          scope?: NimiAppScope | null;
          viewKey?: string | null;
          retained?: boolean;
          reason?: NimiScopeChangeReason;
        }>
      ).detail;
      this._applyScope(shell, detail?.scope ?? null, detail?.viewKey ?? null, {
        retained: detail?.retained,
        reason: detail?.reason,
      });
    };
    const onSlotChange = (ev: Event): void => {
      const detail = (ev as CustomEvent<{ slotId?: string; slot?: NimiShellSlotState }>)
        .detail;
      if (detail?.slotId && detail.slotId !== this._coachSlotId) {
        return;
      }
      const nextReady =
        this._state.connected &&
        isNimiSlotReady(detail?.slot ?? this._getCoachSlotState(shell));
      if (nextReady !== this._state.coachSlotReady) {
        this._state = {
          ...this._state,
          coachSlotReady: nextReady,
        };
        this._deps.onStateChange?.(this._state);
      }
    };
    const onRevoked = (ev: Event): void => {
      const detail = (ev as CustomEvent<{ reasonCode?: string }>).detail;
      this._handleRevoked(detail?.reasonCode || 'revoked');
    };
    const onDisconnected = (ev: Event): void => {
      const detail = (ev as CustomEvent<{ manual?: boolean; retained?: boolean }>).detail;
      this._handleDisconnected(detail);
    };
    const onStateChange = (ev: Event): void => {
      const detail = (ev as CustomEvent<{ snapshot?: NimiAppSessionSnapshot }>).detail;
      if (detail?.snapshot) {
        this._handleSnapshotStateChange(detail.snapshot);
      }
    };

    shell.addEventListener('nimi:ready', onReady);
    shell.addEventListener('nimi:scope-change', onScopeChange);
    shell.addEventListener('nimi:slot-change', onSlotChange);
    shell.addEventListener('nimi:revoked', onRevoked);
    shell.addEventListener('nimi:disconnected', onDisconnected);
    shell.addEventListener('nimi:state-change', onStateChange);

    this._cleanupListeners = () => {
      shell.removeEventListener('nimi:ready', onReady);
      shell.removeEventListener('nimi:scope-change', onScopeChange);
      shell.removeEventListener('nimi:slot-change', onSlotChange);
      shell.removeEventListener('nimi:revoked', onRevoked);
      shell.removeEventListener('nimi:disconnected', onDisconnected);
      shell.removeEventListener('nimi:state-change', onStateChange);
    };

    onReady();
  }

  private _applyScope(
    shell: NimiShellElement,
    rawScope: NimiAppScope | null | undefined,
    explicitViewKey: string | null,
    meta?: NimiScopeChangeMeta,
    snapshotOverride?: NimiAppSessionSnapshot,
  ): void {
    const activeSnapshot = snapshotOverride ?? shell?.snapshot;
    if (activeSnapshot?.revoked && rawScope != null) {
      this._handleRevoked(
        this._state.revokedReason ?? activeSnapshot.issue?.reasonCode ?? 'revoked',
      );
      return;
    }
    const scope = rawScope ?? null;
    const prevScope = this._state.scope;
    const prevViewKey = this._state.viewKey;
    const clearOnNullScope =
      scope === null && shouldClearNimiAuthCachesOnScopeClear(meta);
    const nextViewKey =
      scope !== null
        ? resolveStableViewKey(shell, scope, explicitViewKey)
        : clearOnNullScope
          ? null
          : (explicitViewKey ?? shell?.snapshot?.view?.viewKey ?? prevViewKey ?? null);

    const scopeCleared = prevScope !== null && scope === null;
    const accountSwitched =
      prevViewKey !== null && nextViewKey !== null && prevViewKey !== nextViewKey;

    if (accountSwitched) {
      this._abortAll('account-switched');
      this._deps.onClearAuthCaches?.();
    } else if (scopeCleared) {
      const abortReason =
        meta?.reason ?? (clearOnNullScope ? 'scope-cleared' : 'transient-disconnect');
      this._abortAll(abortReason);
      if (clearOnNullScope) {
        this._deps.onClearAuthCaches?.();
      }
    } else if (clearOnNullScope && prevViewKey !== null) {
      this._abortAll(meta?.reason ?? 'signed-out');
      this._deps.onClearAuthCaches?.();
    }

    const connected = scope !== null && !scope.signal.aborted;
    const nextRevokedReason =
      scope !== null
        ? null
        : meta?.reason === 'revoked'
          ? (this._state.revokedReason ?? 'revoked')
          : clearOnNullScope
            ? null
            : this._state.revokedReason;

    this._state = {
      shellReady: true,
      connected,
      viewKey: nextViewKey,
      scope,
      coachSlotReady: connected && isNimiSlotReady(this._getCoachSlotState(shell)),
      revokedReason: nextRevokedReason,
    };
    this._deps.onStateChange?.(this._state);
  }

  private _handleDisconnected(detail?: {
    readonly manual?: boolean;
    readonly retained?: boolean;
  }): void {
    const shouldClear = detail?.retained === false || detail?.manual === true;
    const reason = detail?.manual ? 'manual-disconnect' : 'transient-disconnect';
    this._abortAll(reason);
    if (shouldClear) {
      this._deps.onClearAuthCaches?.();
    }
    this._state = {
      shellReady: this._state.shellReady,
      connected: false,
      viewKey: shouldClear ? null : this._state.viewKey,
      scope: null,
      coachSlotReady: false,
      revokedReason: shouldClear ? null : this._state.revokedReason,
    };
    this._deps.onStateChange?.(this._state);
  }

  private _handleRevoked(reason: string): void {
    if (this._state.revokedReason === reason) {
      return;
    }
    this._abortAll(reason);
    this._deps.onClearAuthCaches?.();
    this._state = {
      shellReady: true,
      connected: false,
      viewKey: null,
      scope: null,
      coachSlotReady: false,
      revokedReason: reason,
    };
    this._deps.onStateChange?.(this._state);
  }

  private _handleSnapshotStateChange(snapshot: NimiAppSessionSnapshot): void {
    if (snapshot.revoked) {
      this._handleRevoked(
        this._state.revokedReason ?? snapshot.issue?.reasonCode ?? 'revoked',
      );
      return;
    }
    const signedOut =
      snapshot.identity.status === 'signed-out' ||
      (snapshot.runtime.status === 'disconnected' &&
        snapshot.runtime.reason === 'signed-out');
    if (!signedOut) {
      const manualDisconnect =
        snapshot.runtime.status === 'disconnected' &&
        snapshot.runtime.reason === 'manual-disconnect';
      const view = snapshot.view;
      if (
        this._shell &&
        ((view?.scope ?? null) !== this._state.scope ||
          (view && view.viewKey !== this._state.viewKey) ||
          (manualDisconnect && (this._state.viewKey !== null || this._state.connected)))
      ) {
        this._applyScope(
          this._shell,
          view?.scope,
          view?.viewKey ?? null,
          manualDisconnect ? { retained: false, reason: 'manual-disconnect' } : undefined,
          snapshot,
        );
      }
      return;
    }
    const hadSessionOrCaches =
      this._state.connected || this._state.scope !== null || this._state.viewKey !== null;
    if (hadSessionOrCaches) {
      this._abortAll('signed-out');
      this._deps.onClearAuthCaches?.();
    }
    if (!hadSessionOrCaches && this._state.revokedReason === null) {
      return;
    }
    this._state = {
      shellReady: this._state.shellReady,
      connected: false,
      viewKey: null,
      scope: null,
      coachSlotReady: false,
      revokedReason: null,
    };
    this._deps.onStateChange?.(this._state);
  }

  private _getCoachSlotState(shell: NimiShellElement): NimiShellSlotState | null {
    if (typeof shell.getSlotState !== 'function') {
      return null;
    }
    return shell.getSlotState(this._coachSlotId);
  }

  private _abortAll(reason: string): void {
    this._deps.onAbortActiveWork?.(reason);
    for (const handler of [...this._abortHandlers]) {
      try {
        handler(reason);
      } catch {
        // Ignore teardown handler errors.
      }
    }
  }
}
