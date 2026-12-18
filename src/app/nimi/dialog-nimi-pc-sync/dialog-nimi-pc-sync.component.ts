import {
  ChangeDetectionStrategy,
  Component,
  computed,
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
import type { GuestImportPromptDecision } from '../nimi-pc-sync.core';
import {
  NimiPcSyncService,
  type LocalGuestWorkspaceStats,
} from '../nimi-pc-sync.service';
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

  readonly localStats = signal<LocalGuestWorkspaceStats | null>(null);
  readonly busy = signal(false);
  readonly statusMessage = signal<string | null>(null);
  readonly errorMessage = signal<string | null>(null);
  readonly guestPrompt = signal<GuestImportPromptDecision>('none');
  readonly confirmRestorePending = signal(false);

  readonly formattedRemoteSize = computed(() => {
    const meta = this.remoteMeta();
    if (!meta) return '';
    return `${Math.max(1, Math.round(meta.sizeBytes / 1024))} KiB`;
  });

  async ngOnInit(): Promise<void> {
    await this.refreshLocalStats();
    // If the user is ALREADY passively connected, inspect remote metadata silently
    // so the dialog shows accurate remote state immediately without forcing login.
    if (this.sessionState().connected && !this.remoteChecked()) {
      await this.checkRemoteBackup();
    }
  }

  async refreshLocalStats(): Promise<void> {
    this.localStats.set(await this._syncService.getLocalWorkspaceStats());
  }

  async checkRemoteBackup(): Promise<void> {
    this.errorMessage.set(null);
    this.statusMessage.set(null);
    this.confirmRestorePending.set(false);
    this.busy.set(true);
    try {
      const res = await this._syncService.checkRemoteBackup();
      if (res.connectionRequired) {
        return;
      }
      if (!res.ok) {
        this.errorMessage.set(res.message ?? 'Could not check Nimi PC backup.');
        return;
      }
      this.guestPrompt.set(res.guestPrompt ?? 'none');
      this.statusMessage.set(
        res.remoteFound
          ? 'Connected to Nimi PC backup metadata.'
          : 'Connected to Nimi PC. No Super Productivity backup has been saved yet.',
      );
    } finally {
      this.busy.set(false);
    }
  }

  async saveToNimiPc(): Promise<void> {
    this.errorMessage.set(null);
    this.statusMessage.set(null);
    this.confirmRestorePending.set(false);
    this.busy.set(true);
    try {
      const res = await this._syncService.saveToNimiPc();
      if (res.connectionRequired) {
        return;
      }
      if (!res.ok) {
        this.errorMessage.set(res.message ?? 'Save to Nimi PC failed.');
        return;
      }
      this.guestPrompt.set('none');
      this.statusMessage.set(
        `Confirmed backup saved to Nimi PC (${res.meta?.storageMode === 'asset-overflow' ? 'asset overflow >200 KiB' : 'inline JSON'}).`,
      );
      await this.refreshLocalStats();
    } finally {
      this.busy.set(false);
    }
  }

  requestRestoreFromNimiPc(): void {
    const local = this.localStats();
    if (local?.hasNonEmptyGuestData && !this.confirmRestorePending()) {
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
      this.guestPrompt.set('none');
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

  dismissGuestPrompt(): void {
    this._syncService.dismissGuestImportPrompt();
    this.guestPrompt.set('none');
    this.statusMessage.set(
      'Kept local Guest IndexedDB data isolated. No sync performed.',
    );
  }
}
