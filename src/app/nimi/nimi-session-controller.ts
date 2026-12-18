import type { NimiAppScope, NimiShellElement } from '@nimiplatform/app-shell';

export interface NimiSessionState {
  readonly shellReady: boolean;
  readonly connected: boolean;
  readonly viewKey: string | null;
  readonly scope: NimiAppScope | null;
  readonly revokedReason: string | null;
}

export interface NimiSessionControllerDeps {
  readonly getShell: () => NimiShellElement | null;
  readonly waitForShell: () => Promise<NimiShellElement | null>;
  readonly onClearAuthCaches?: () => void;
  readonly onAbortActiveWork?: (reason: string) => void;
  readonly onStateChange?: (state: NimiSessionState) => void;
}

/**
 * Passive Nimi shell lifecycle controller for guest-preview apps.
 *
 * - Observes existing `<nimi-shell>` scope passively on startup (NEVER triggers
 *   `requireNimiRuntime({ silent: false })` or opens Nimi Center on boot).
 * - Immediately aborts all active AI work and clears authenticated in-memory
 *   sync caches whenever scope clears (`scope: null`), switches accounts
 *   (`viewKey` changes), disconnects, or is revoked.
 */
export class NimiSessionController {
  private _state: NimiSessionState = {
    shellReady: false,
    connected: false,
    viewKey: null,
    scope: null,
    revokedReason: null,
  };
  private _shell: NimiShellElement | null = null;
  private _disposed = false;
  private _cleanupListeners: (() => void) | null = null;
  private readonly _abortHandlers = new Set<(reason: string) => void>();
  private readonly _promptedGuestViewKeys = new Set<string>();

  constructor(private readonly _deps: NimiSessionControllerDeps) {}

  get state(): NimiSessionState {
    return this._state;
  }

  registerAbortHandler(handler: (reason: string) => void): () => void {
    this._abortHandlers.add(handler);
    return () => {
      this._abortHandlers.delete(handler);
    };
  }

  hasPromptedGuestImport(viewKey: string): boolean {
    return this._promptedGuestViewKeys.has(viewKey);
  }

  markGuestImportPrompted(viewKey: string): void {
    this._promptedGuestViewKeys.add(viewKey);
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
      this._applyScope(shell.scope, null);
      return;
    }
    this._cleanupListeners?.();
    this._shell = shell;

    const onReady = (): void => {
      this._applyScope(shell.scope, null);
    };
    const onScopeChange = (ev: Event): void => {
      const detail = (
        ev as CustomEvent<{ scope: NimiAppScope | null; viewKey: string | null }>
      ).detail;
      this._applyScope(detail?.scope ?? null, detail?.viewKey ?? null);
    };
    const onRevoked = (ev: Event): void => {
      const detail = (ev as CustomEvent<{ reasonCode?: string }>).detail;
      this._handleDisconnectOrRevoke(detail?.reasonCode || 'revoked', true);
    };
    const onDisconnected = (): void => {
      this._handleDisconnectOrRevoke('disconnected', false);
    };

    shell.addEventListener('nimi:ready', onReady);
    shell.addEventListener('nimi:scope-change', onScopeChange);
    shell.addEventListener('nimi:revoked', onRevoked);
    shell.addEventListener('nimi:disconnected', onDisconnected);

    this._cleanupListeners = () => {
      shell.removeEventListener('nimi:ready', onReady);
      shell.removeEventListener('nimi:scope-change', onScopeChange);
      shell.removeEventListener('nimi:revoked', onRevoked);
      shell.removeEventListener('nimi:disconnected', onDisconnected);
    };

    this._applyScope(shell.scope, shell.scope?.viewKey ?? null);
  }

  private _applyScope(scope: NimiAppScope | null, explicitViewKey: string | null): void {
    const prevScope = this._state.scope;
    const prevViewKey = this._state.viewKey;
    const nextViewKey = scope?.viewKey ?? explicitViewKey ?? null;

    const scopeCleared = prevScope !== null && scope === null;
    const accountSwitched =
      prevViewKey !== null && nextViewKey !== null && prevViewKey !== nextViewKey;

    if (scopeCleared || accountSwitched) {
      this._abortAll(accountSwitched ? 'account-switched' : 'scope-cleared');
      this._deps.onClearAuthCaches?.();
    }

    this._state = {
      shellReady: true,
      connected: scope !== null && !scope.signal.aborted,
      viewKey: nextViewKey,
      scope,
      revokedReason: scope !== null ? null : this._state.revokedReason,
    };
    this._deps.onStateChange?.(this._state);
  }

  private _handleDisconnectOrRevoke(reason: string, isRevoked: boolean): void {
    this._abortAll(reason);
    this._deps.onClearAuthCaches?.();
    this._state = {
      shellReady: this._state.shellReady,
      connected: false,
      viewKey: null,
      scope: null,
      revokedReason: isRevoked ? reason : null,
    };
    this._deps.onStateChange?.(this._state);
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
