import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  inject,
  OnInit,
  signal,
} from '@angular/core';
import { MatButton, MatIconButton } from '@angular/material/button';
import {
  MatDialogActions,
  MatDialogClose,
  MatDialogContent,
  MatDialogTitle,
} from '@angular/material/dialog';
import { MatIcon } from '@angular/material/icon';
import { MatProgressBar } from '@angular/material/progress-bar';
import type { NimiBackupConflictSummary } from '../nimi-pc-sync.core';
import { NimiPcSyncService, type LocalWorkspaceStats } from '../nimi-pc-sync.service';
import { NimiSessionService } from '../nimi-session.service';

@Component({
  selector: 'dialog-nimi-pc-sync',
  templateUrl: './dialog-nimi-pc-sync.component.html',
  styleUrls: ['./dialog-nimi-pc-sync.component.scss'],
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    MatButton,
    MatIconButton,
    MatDialogTitle,
    MatDialogContent,
    MatDialogActions,
    MatDialogClose,
    MatIcon,
    MatProgressBar,
  ],
})
export class DialogNimiPcSyncComponent implements OnInit {
  private readonly _syncService = inject(NimiPcSyncService);
  private readonly _sessionService = inject(NimiSessionService);

  readonly sessionState = this._sessionService.state;
  readonly remoteMeta = this._sessionService.remoteBackupMeta;
  readonly remoteChecked = this._sessionService.remoteBackupChecked;
  readonly lastConfirmedSyncAt = this._sessionService.lastConfirmedSyncAt;

  readonly localStats = signal<LocalWorkspaceStats | null>(null);
  readonly busy = signal(false);
  readonly statusMessage = signal<string | null>(null);
  readonly errorMessage = signal<string | null>(null);
  readonly confirmRestorePending = signal(false);
  readonly confirmSaveConflictPending = signal(false);
  readonly saveConflictSummary = signal<NimiBackupConflictSummary | null>(null);

  private _lastObservedViewKey: string | null = this._sessionService.state().viewKey;

  constructor() {
    effect(() => {
      const state = this.sessionState();
      const nextViewKey = state.viewKey;
      if (nextViewKey !== this._lastObservedViewKey || state.revokedReason !== null) {
        this._lastObservedViewKey = nextViewKey;
        this.confirmRestorePending.set(false);
        this.confirmSaveConflictPending.set(false);
        this.saveConflictSummary.set(null);
        this.statusMessage.set(null);
      }
    });
  }

  readonly formattedRemoteSize = computed(() => {
    const meta = this.remoteMeta();
    if (!meta) return '';
    return `${Math.max(1, Math.round(meta.sizeBytes / 1024))} KiB`;
  });

  async ngOnInit(): Promise<void> {
    await this.refreshLocalStats();
    // If a passive session is already active, silently inspect remote metadata
    // without opening Nimi Center or prompting the user.
    if (this.sessionState().connected && !this.remoteChecked()) {
      await this.checkRemoteBackup({ silent: true });
    }
  }

  async refreshLocalStats(): Promise<void> {
    this.localStats.set(await this._syncService.getLocalWorkspaceStats());
  }

  async checkRemoteBackup(options?: { readonly silent?: boolean }): Promise<void> {
    this.errorMessage.set(null);
    if (!options?.silent) {
      this.statusMessage.set(null);
    }
    this.confirmRestorePending.set(false);
    this.busy.set(true);
    try {
      const res = await this._syncService.checkRemoteBackup(options);
      if (res.connectionRequired) {
        return;
      }
      if (!res.ok) {
        if (!options?.silent) {
          this.errorMessage.set(res.message ?? 'Could not check Nimi PC backup.');
        }
        return;
      }
      if (!options?.silent) {
        this.statusMessage.set(
          res.remoteFound
            ? 'Nimi PC backup metadata refreshed.'
            : 'No Super Productivity backup has been saved to Nimi PC yet.',
        );
      }
    } finally {
      this.busy.set(false);
    }
  }

  async saveToNimiPc(options?: { readonly forceOverwrite?: boolean }): Promise<void> {
    this.errorMessage.set(null);
    this.statusMessage.set(null);
    this.confirmRestorePending.set(false);
    this.confirmSaveConflictPending.set(false);
    this.saveConflictSummary.set(null);
    this.busy.set(true);
    try {
      const res = await this._syncService.saveToNimiPc(options);
      if (res.connectionRequired) {
        return;
      }
      if (res.conflict) {
        this.confirmSaveConflictPending.set(true);
        this.saveConflictSummary.set(res.conflictSummary ?? null);
        return;
      }
      if (!res.ok) {
        this.errorMessage.set(res.message ?? 'Save to Nimi PC failed.');
        return;
      }
      const preservedNote = res.conflictCopyPath
        ? ' Previous remote backup preserved under conflicts.'
        : '';
      this.statusMessage.set(
        `Backup saved to Nimi PC (${res.meta?.storageMode === 'asset-overflow' ? 'asset overflow >200 KiB' : 'inline JSON'}).${preservedNote}`,
      );
      await this.refreshLocalStats();
    } finally {
      this.busy.set(false);
    }
  }

  requestRestoreFromNimiPc(): void {
    this.confirmSaveConflictPending.set(false);
    this.saveConflictSummary.set(null);
    const local = this.localStats();
    if (local?.hasLocalTasks && !this.confirmRestorePending()) {
      this.confirmRestorePending.set(true);
      return;
    }
    void this.executeRestoreFromNimiPc();
  }

  async executeRestoreFromNimiPc(): Promise<void> {
    this.errorMessage.set(null);
    this.statusMessage.set(null);
    this.confirmRestorePending.set(false);
    this.busy.set(true);
    try {
      const res = await this._syncService.restoreFromNimiPc();
      if (res.connectionRequired) {
        return;
      }
      if (!res.ok) {
        this.errorMessage.set(res.message ?? 'Restore from Nimi PC failed.');
        return;
      }
      this.statusMessage.set(
        res.remoteFound
          ? 'Restored complete Super Productivity backup from Nimi PC.'
          : (res.message ?? 'No backup exists on Nimi PC yet.'),
      );
      await this.refreshLocalStats();
    } finally {
      this.busy.set(false);
    }
  }
}
