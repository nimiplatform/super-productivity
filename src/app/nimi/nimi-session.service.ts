import { DestroyRef, Injectable, inject, signal } from '@angular/core';
import { getActiveNimiShell, waitForActiveNimiShell } from './nimi-env';
import { NimiSessionController, type NimiSessionState } from './nimi-session-controller';
import type { NimiRemoteBackupMeta } from './nimi-pc-sync.core';

@Injectable({
  providedIn: 'root',
})
export class NimiSessionService {
  private readonly _destroyRef = inject(DestroyRef);

  readonly state = signal<NimiSessionState>({
    shellReady: false,
    connected: false,
    viewKey: null,
    scope: null,
    coachSlotReady: false,
    revokedReason: null,
  });

  readonly remoteBackupMeta = signal<NimiRemoteBackupMeta | null>(null);
  readonly remoteBackupChecked = signal<boolean>(false);
  readonly lastConfirmedSyncAt = signal<string | null>(null);
  readonly lastSyncedRemoteSha256 = signal<string | null>(null);

  private readonly _controller: NimiSessionController;

  constructor() {
    this._controller = new NimiSessionController({
      getShell: () => getActiveNimiShell(),
      waitForShell: () => waitForActiveNimiShell(5000),
      onClearAuthCaches: () => this.clearAuthenticatedCaches(),
      onStateChange: (nextState) => {
        this.state.set(nextState);
      },
    });

    this._destroyRef.onDestroy(() => {
      this._controller.dispose();
    });

    // Strictly passive initialization: observes an existing scope if already
    // connected, and NEVER opens Nimi Center or calls requireNimiRuntime on boot.
    void this._controller.initPassive();
  }

  registerAbortHandler(handler: (reason: string) => void): () => void {
    return this._controller.registerAbortHandler(handler);
  }

  clearAuthenticatedCaches(): void {
    this.remoteBackupMeta.set(null);
    this.remoteBackupChecked.set(false);
    this.lastConfirmedSyncAt.set(null);
    this.lastSyncedRemoteSha256.set(null);
  }
}
