import {
  isNimiSlotReady,
  type NimiAppScope,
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
    detail?.reason === 'manual-disconnect'
  );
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
    if (this._shell === shell) {
      this._applyScope(shell, shell.scope, shell.scope?.viewKey ?? null);
      return;
    }
    this._cleanupListeners?.();
    this._shell = shell;

    const onReady = (): void => {
      this._applyScope(shell, shell.scope, shell.scope?.viewKey ?? null);
    };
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

    shell.addEventListener('nimi:ready', onReady);
    shell.addEventListener('nimi:scope-change', onScopeChange);
    shell.addEventListener('nimi:slot-change', onSlotChange);
    shell.addEventListener('nimi:revoked', onRevoked);
    shell.addEventListener('nimi:disconnected', onDisconnected);

    this._cleanupListeners = () => {
      shell.removeEventListener('nimi:ready', onReady);
      shell.removeEventListener('nimi:scope-change', onScopeChange);
      shell.removeEventListener('nimi:slot-change', onSlotChange);
      shell.removeEventListener('nimi:revoked', onRevoked);
      shell.removeEventListener('nimi:disconnected', onDisconnected);
    };

    this._applyScope(shell, shell.scope, shell.scope?.viewKey ?? null);
  }

  private _applyScope(
    shell: NimiShellElement,
    scope: NimiAppScope | null,
    explicitViewKey: string | null,
    meta?: NimiScopeChangeMeta,
  ): void {
    const prevScope = this._state.scope;
    const prevViewKey = this._state.viewKey;
    const clearOnNullScope =
      scope === null && shouldClearNimiAuthCachesOnScopeClear(meta);
    const nextViewKey =
      scope !== null
        ? (scope.viewKey ?? explicitViewKey ?? null)
        : clearOnNullScope
          ? null
          : (explicitViewKey ?? prevViewKey ?? null);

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
          ? 'revoked'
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
    this._abortAll(reason);
    this._deps.onClearAuthCaches?.();
    this._state = {
      shellReady: this._state.shellReady,
      connected: false,
      viewKey: null,
      scope: null,
      coachSlotReady: false,
      revokedReason: reason,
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
