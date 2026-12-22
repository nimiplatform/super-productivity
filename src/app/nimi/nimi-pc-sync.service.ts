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
import { TaskService } from '../features/tasks/task.service';
import { BackupService } from '../op-log/backup/backup.service';
import type { AllModelConfig, AppDataComplete } from '../op-log/model/model-config';
import type { CompleteBackup } from '../op-log/core/types/sync.types';
import { getActiveNimiShell, guardNimiAction } from './nimi-env';
import {
  executeCheckRemoteNimiBackup,
  executeRestoreBackupFromNimiPc,
  executeSaveBackupToNimiPc,
  NIMI_JSON_OVERFLOW_BYTES,
  type NimiSyncActionResult,
} from './nimi-pc-sync.core';
import { NimiSessionService } from './nimi-session.service';

export type { NimiSyncActionResult };

export interface LocalWorkspaceStats {
  readonly taskCount: number;
  readonly completedTaskCount: number;
  readonly projectCount: number;
  readonly hasLocalTasks: boolean;
}

@Injectable({
  providedIn: 'root',
})
export class NimiPcSyncService {
  private readonly _backupService = inject(BackupService);
  private readonly _localDraftService = inject(LocalDraftService);
  private readonly _taskService = inject(TaskService);
  private readonly _store = inject(Store);
  private readonly _snackService = inject(SnackService);
  private readonly _router = inject(Router);
  private readonly _sessionService = inject(NimiSessionService);

  async getLocalWorkspaceStats(): Promise<LocalWorkspaceStats> {
    const [tasks, projects] = await Promise.all([
      firstValueFrom(this._store.select(selectAllTasks)),
      firstValueFrom(this._store.select(selectUnarchivedProjects)),
    ]);
    const completedTaskCount = tasks.filter((t) => t.isDone).length;
    return {
      taskCount: tasks.length,
      completedTaskCount,
      projectCount: projects.length,
      hasLocalTasks: tasks.length > 0,
    };
  }

  /**
   * Checks Nimi PC backup metadata on demand (or silently when already connected).
   * Never mutates local IndexedDB or remote Nimi PC storage automatically.
   */
  async checkRemoteBackup(options?: {
    readonly silent?: boolean;
  }): Promise<NimiSyncActionResult> {
    return executeCheckRemoteNimiBackup({
      silent: options?.silent,
      requireRuntime: (opts) =>
        guardNimiAction({
          feature: opts.feature ?? 'Nimi PC Sync',
          action: opts.action ?? 'storage',
          ...(opts.silent !== undefined ? { silent: opts.silent } : {}),
        }),
      getShell: () => getActiveNimiShell(),
      getSessionState: () => this._sessionService.state(),
      onChecked: (meta) => {
        this._sessionService.remoteBackupChecked.set(true);
        this._sessionService.remoteBackupMeta.set(meta);
      },
    });
  }

  /**
   * Explicitly exports Super Productivity's complete backup and saves it to
   * Nimi PC Runtime storage (`super-productivity/v1/backup.json`, overflowing
   * payloads over 200 KiB into managed assets).
   */
  async saveToNimiPc(options?: {
    readonly forceOverwrite?: boolean;
  }): Promise<NimiSyncActionResult> {
    const expectedRemoteSha256 = this._sessionService.remoteBackupChecked()
      ? (this._sessionService.remoteBackupMeta()?.sha256 ?? null)
      : null;
    const result = await executeSaveBackupToNimiPc({
      requireRuntime: (opts) =>
        guardNimiAction({
          feature: opts.feature ?? 'Save Backup to Nimi PC',
          action: opts.action ?? 'storage',
        }),
      getShell: () => getActiveNimiShell(),
      getSessionState: () => this._sessionService.state(),
      flushTimer: () => this._taskService.flushAccumulatedTimeSpent(),
      loadCompleteBackup: async () =>
        (await this._backupService.loadCompleteBackup(true)) as unknown as Record<
          string,
          unknown
        >,
      appVersion: environment.version,
      overflowThresholdBytes: NIMI_JSON_OVERFLOW_BYTES,
      expectedRemoteSha256,
      forceOverwrite: options?.forceOverwrite,
      onConflict: (remoteMeta) => {
        this._sessionService.remoteBackupChecked.set(true);
        this._sessionService.remoteBackupMeta.set(remoteMeta);
      },
      onSaved: (savedMeta) => {
        this._sessionService.remoteBackupChecked.set(true);
        this._sessionService.remoteBackupMeta.set(savedMeta);
        this._sessionService.lastConfirmedSyncAt.set(savedMeta.savedAt);
      },
    });

    if (result.ok && result.meta) {
      this._snackService.open({
        type: 'SUCCESS',
        msg: result.conflictCopyPath
          ? `Saved backup to Nimi PC (${result.meta.summary.taskCount} tasks) and preserved previous remote copy.`
          : `Saved backup to Nimi PC (${result.meta.summary.taskCount} tasks, ${Math.max(1, Math.round(result.meta.sizeBytes / 1024))} KiB).`,
        isSkipTranslate: true,
      });
    } else if (
      !result.ok &&
      !result.connectionRequired &&
      !result.conflict &&
      result.message
    ) {
      this._snackService.open({
        type: 'ERROR',
        msg: result.message,
        isSkipTranslate: true,
      });
    }

    return result;
  }

  /**
   * Explicitly reads the saved backup from Nimi PC Runtime storage and imports
   * it into Super Productivity's IndexedDB + NgRx store inline (no page reload).
   */
  async restoreFromNimiPc(): Promise<NimiSyncActionResult> {
    const result = await executeRestoreBackupFromNimiPc({
      requireRuntime: (opts) =>
        guardNimiAction({
          feature: opts.feature ?? 'Restore Backup from Nimi PC',
          action: opts.action ?? 'storage',
        }),
      getShell: () => getActiveNimiShell(),
      getSessionState: () => this._sessionService.state(),
      importCompleteBackup: async (backup) => {
        await this._backupService.importCompleteBackup(
          backup as unknown as AppDataComplete | CompleteBackup<AllModelConfig>,
          true,
          true,
          true,
        );
        this._localDraftService.deleteAllDrafts();
      },
      onEmptyRemote: () => {
        this._sessionService.remoteBackupChecked.set(true);
        this._sessionService.remoteBackupMeta.set(null);
      },
      onRestored: (meta) => {
        this._sessionService.remoteBackupChecked.set(true);
        this._sessionService.remoteBackupMeta.set(meta);
        this._sessionService.lastConfirmedSyncAt.set(new Date().toISOString());
      },
    });

    if (result.ok && result.remoteFound && result.meta) {
      await this._router.navigate([`tag/${TODAY_TAG.id}/tasks`]);
      this._snackService.open({
        type: 'SUCCESS',
        msg: `Restored ${result.meta.summary.taskCount} tasks from Nimi PC backup.`,
        isSkipTranslate: true,
      });
    } else if (!result.ok && !result.connectionRequired && result.message) {
      this._snackService.open({
        type: 'ERROR',
        msg: result.message,
        isSkipTranslate: true,
      });
    }

    return result;
  }
}
