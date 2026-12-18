import { Injectable, inject } from '@angular/core';
import { Router } from '@angular/router';
import { Store } from '@ngrx/store';
import { firstValueFrom } from 'rxjs';
import { environment } from '../../environments/environment';
import { LocalDraftService } from '../core/draft/local-draft.service';
import { SnackService } from '../core/snack/snack.service';
import { selectUnarchivedProjects } from '../features/project/store/project.selectors';
import { TODAY_TAG } from '../features/tag/tag.const';
import { selectAllTasks } from '../features/tasks/store/task.selectors';
import { BackupService } from '../op-log/backup/backup.service';
import type { AllModelConfig, AppDataComplete } from '../op-log/model/model-config';
import type { CompleteBackup } from '../op-log/core/types/sync.types';
import { guardNimiAction, isNimiConnectionRequiredResult } from './nimi-env';
import {
  classifyGuestImportPrompt,
  inspectRemoteNimiBackup,
  NIMI_JSON_OVERFLOW_BYTES,
  readBackupFromNimiPc,
  saveBackupToNimiPc,
  type GuestImportPromptDecision,
  type NimiRemoteBackupMeta,
} from './nimi-pc-sync.core';
import { NimiSessionService } from './nimi-session.service';

export interface LocalGuestWorkspaceStats {
  readonly taskCount: number;
  readonly completedTaskCount: number;
  readonly projectCount: number;
  readonly hasNonEmptyGuestData: boolean;
}

export interface NimiSyncActionResult {
  readonly ok: boolean;
  readonly connectionRequired?: boolean;
  readonly remoteFound?: boolean;
  readonly meta?: NimiRemoteBackupMeta | null;
  readonly guestPrompt?: GuestImportPromptDecision;
  readonly message?: string;
}

@Injectable({
  providedIn: 'root',
})
export class NimiPcSyncService {
  private readonly _backupService = inject(BackupService);
  private readonly _localDraftService = inject(LocalDraftService);
  private readonly _store = inject(Store);
  private readonly _snackService = inject(SnackService);
  private readonly _router = inject(Router);
  private readonly _sessionService = inject(NimiSessionService);

  async getLocalWorkspaceStats(): Promise<LocalGuestWorkspaceStats> {
    const [tasks, projects] = await Promise.all([
      firstValueFrom(this._store.select(selectAllTasks)),
      firstValueFrom(this._store.select(selectUnarchivedProjects)),
    ]);
    const completedTaskCount = tasks.filter((t) => t.isDone).length;
    return {
      taskCount: tasks.length,
      completedTaskCount,
      projectCount: projects.length,
      hasNonEmptyGuestData: tasks.length > 0,
    };
  }

  /**
   * Explicitly connects/checks Nimi PC storage when triggered by the user.
   * Never mutates local IndexedDB or remote Nimi PC storage automatically.
   */
  async checkRemoteBackup(): Promise<NimiSyncActionResult> {
    const guard = await guardNimiAction({
      feature: 'Nimi PC Sync',
      action: 'storage',
    });
    if (!guard.ok) {
      if (isNimiConnectionRequiredResult(guard)) {
        return { ok: false, connectionRequired: true };
      }
      return { ok: false, message: 'Nimi PC storage is currently unavailable.' };
    }

    try {
      const inspected = await inspectRemoteNimiBackup(guard.scope.client.storage);
      this._sessionService.remoteBackupChecked.set(true);
      this._sessionService.remoteBackupMeta.set(inspected.found ? inspected : null);

      const localStats = await this.getLocalWorkspaceStats();
      const viewKey = guard.scope.viewKey;
      const guestPrompt = classifyGuestImportPrompt({
        hasNonEmptyGuestData: localStats.hasNonEmptyGuestData,
        alreadyPromptedForView: this._sessionService.hasPromptedGuestImport(viewKey),
        remoteFound: inspected.found,
      });

      return {
        ok: true,
        remoteFound: inspected.found,
        meta: inspected.found ? inspected : null,
        guestPrompt,
      };
    } catch (error) {
      const msg =
        error instanceof Error ? error.message : 'Failed to inspect Nimi PC backup.';
      return { ok: false, message: msg };
    }
  }

  /**
   * Explicitly exports Super Productivity's complete backup and saves it to
   * Nimi PC Runtime storage (`super-productivity/v1/backup.json`, overflowing
   * payloads over 200 KiB into managed assets).
   */
  async saveToNimiPc(): Promise<NimiSyncActionResult> {
    const guard = await guardNimiAction({
      feature: 'Save Backup to Nimi PC',
      action: 'storage',
    });
    if (!guard.ok) {
      if (isNimiConnectionRequiredResult(guard)) {
        return { ok: false, connectionRequired: true };
      }
      return { ok: false, message: 'Nimi PC storage is currently unavailable.' };
    }

    try {
      const completeBackup = await this._backupService.loadCompleteBackup(true);
      const savedMeta = await saveBackupToNimiPc(
        guard.scope.client.storage,
        completeBackup as unknown as Record<string, unknown>,
        {
          appVersion: environment.version,
          overflowThresholdBytes: NIMI_JSON_OVERFLOW_BYTES,
        },
      );

      this._sessionService.markGuestImportPrompted(guard.scope.viewKey);
      this._sessionService.remoteBackupChecked.set(true);
      this._sessionService.remoteBackupMeta.set(savedMeta);
      this._sessionService.lastConfirmedSyncAt.set(savedMeta.savedAt);

      this._snackService.open({
        type: 'SUCCESS',
        msg: `Saved backup to Nimi PC (${savedMeta.summary.taskCount} tasks, ${Math.max(1, Math.round(savedMeta.sizeBytes / 1024))} KiB).`,
        isSkipTranslate: true,
      });

      return {
        ok: true,
        remoteFound: true,
        meta: savedMeta,
      };
    } catch (error) {
      const msg =
        error instanceof Error ? error.message : 'Failed to save backup to Nimi PC.';
      this._snackService.open({
        type: 'ERROR',
        msg,
        isSkipTranslate: true,
      });
      return { ok: false, message: msg };
    }
  }

  /**
   * Explicitly reads the saved backup from Nimi PC Runtime storage and imports
   * it into Super Productivity's IndexedDB + NgRx store inline (no page reload).
   */
  async restoreFromNimiPc(): Promise<NimiSyncActionResult> {
    const guard = await guardNimiAction({
      feature: 'Restore Backup from Nimi PC',
      action: 'storage',
    });
    if (!guard.ok) {
      if (isNimiConnectionRequiredResult(guard)) {
        return { ok: false, connectionRequired: true };
      }
      return { ok: false, message: 'Nimi PC storage is currently unavailable.' };
    }

    try {
      const remote = await readBackupFromNimiPc(guard.scope.client.storage);
      if (!remote.found) {
        this._sessionService.remoteBackupChecked.set(true);
        this._sessionService.remoteBackupMeta.set(null);
        return {
          ok: true,
          remoteFound: false,
          meta: null,
          message: 'No backup found on your connected Nimi PC yet.',
        };
      }

      await this._backupService.importCompleteBackup(
        remote.backup as unknown as AppDataComplete | CompleteBackup<AllModelConfig>,
        true,
        true,
        true,
      );
      this._localDraftService.deleteAllDrafts();

      this._sessionService.markGuestImportPrompted(guard.scope.viewKey);
      this._sessionService.remoteBackupChecked.set(true);
      this._sessionService.remoteBackupMeta.set(remote.meta);
      this._sessionService.lastConfirmedSyncAt.set(new Date().toISOString());

      await this._router.navigate([`tag/${TODAY_TAG.id}/tasks`]);

      this._snackService.open({
        type: 'SUCCESS',
        msg: `Restored ${remote.meta.summary.taskCount} tasks from Nimi PC backup.`,
        isSkipTranslate: true,
      });

      return {
        ok: true,
        remoteFound: true,
        meta: remote.meta,
      };
    } catch (error) {
      const msg =
        error instanceof Error ? error.message : 'Failed to restore backup from Nimi PC.';
      this._snackService.open({
        type: 'ERROR',
        msg,
        isSkipTranslate: true,
      });
      return { ok: false, message: msg };
    }
  }

  dismissGuestImportPrompt(): void {
    const viewKey = this._sessionService.state().viewKey;
    if (viewKey) {
      this._sessionService.markGuestImportPrompted(viewKey);
    }
  }
}
