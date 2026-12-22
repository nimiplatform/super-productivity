import {
  isNimiConnectionRequiredResult,
  type NimiAppScope,
  type NimiRequireRuntimeOptions,
  type NimiRequireRuntimeResult,
  type NimiShellElement,
} from '@nimiplatform/app-shell';
import {
  isNimiStorageNotFoundError,
  type NimiLocalAppAssetsClient,
} from '@nimiplatform/sdk/app';
import type { NimiJsonValue } from '@nimiplatform/sdk/contracts';
import {
  isNimiScopeStale,
  resolveStableViewKey,
  type NimiScopeStalenessState,
} from './nimi-session-controller';

export const NIMI_BACKUP_JSON_PATH = 'super-productivity/v1/backup.json' as const;
export const NIMI_BACKUP_ASSET_PATH =
  'super-productivity/v1/backup-payload.json' as const;
export const NIMI_BACKUP_CONFLICT_PREFIX = 'super-productivity/v1/conflicts/' as const;
export const NIMI_JSON_OVERFLOW_BYTES = 200 * 1024;
const ASSET_WRITE_CHUNK_BYTES = 512 * 1024;

export interface NimiBackupConflictSummary {
  readonly sameTaskConflictCount: number;
  readonly conflictingTaskTitles: readonly string[];
  readonly localOnlyTaskCount: number;
  readonly remoteOnlyTaskCount: number;
}

export interface NimiBackupSummary {
  readonly taskCount: number;
  readonly completedTaskCount: number;
  readonly projectCount: number;
  readonly tagCount: number;
  readonly appVersion: string;
}

export interface NimiBackupEnvelopeBase {
  readonly format: 'super-productivity.nimi-backup/v1';
  readonly savedAt: string;
  readonly sizeBytes: number;
  readonly sha256: string;
  readonly summary: NimiBackupSummary;
}

export interface NimiInlineBackupEnvelope extends NimiBackupEnvelopeBase {
  readonly storageMode: 'inline';
  readonly backup: NimiJsonValue;
}

export interface NimiOverflowBackupEnvelope extends NimiBackupEnvelopeBase {
  readonly storageMode: 'asset-overflow';
  readonly assetPath: string;
}

export type NimiBackupEnvelope = NimiInlineBackupEnvelope | NimiOverflowBackupEnvelope;

export interface NimiPcStorageSurface {
  readonly readJson: NimiAppScope['client']['storage']['readJson'];
  readonly writeJson: NimiAppScope['client']['storage']['writeJson'];
  readonly assets: Pick<NimiLocalAppAssetsClient, 'stat' | 'read' | 'write' | 'remove'>;
}

export interface NimiRemoteBackupMeta {
  readonly found: true;
  readonly storageMode: 'inline' | 'asset-overflow';
  readonly savedAt: string;
  readonly sizeBytes: number;
  readonly sha256: string;
  readonly summary: NimiBackupSummary;
  readonly assetPath?: string;
}

export type NimiInspectRemoteResult = { readonly found: false } | NimiRemoteBackupMeta;

export type NimiReadRemoteBackupResult =
  | { readonly found: false }
  | {
      readonly found: true;
      readonly meta: NimiRemoteBackupMeta;
      readonly backup: Record<string, unknown>;
    };

/**
 * Normalizes arbitrary JS values into strict JSON-safe `NimiJsonValue`
 * (stripping `undefined` properties, Dates, and non-plain prototypes) before
 * calling `scope.client.storage.writeJson(...)`.
 */
export const normalizeNimiJsonValue = <T>(value: T): NimiJsonValue =>
  JSON.parse(JSON.stringify(value)) as NimiJsonValue;

export const computePrefixedSha256 = async (bytes: Uint8Array): Promise<string> => {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await crypto.subtle.digest('SHA-256', copy.buffer);
  const hex = Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
  return `sha256:${hex}`;
};

export const summarizeSuperProductivityBackup = (
  backup: Record<string, unknown>,
  appVersion = '20.3.2',
): NimiBackupSummary => {
  const data =
    backup && typeof backup.data === 'object' && backup.data !== null
      ? (backup.data as Record<string, unknown>)
      : backup;

  const taskState = data.task as
    | { ids?: unknown; entities?: Record<string, { isDone?: boolean } | undefined> }
    | undefined;
  const taskIds = Array.isArray(taskState?.ids) ? taskState.ids : [];
  const taskEntities = taskState?.entities ?? {};
  let completedTaskCount = 0;
  for (const id of taskIds) {
    if (typeof id === 'string' && taskEntities[id]?.isDone) {
      completedTaskCount += 1;
    }
  }

  const projectState = data.project as { ids?: unknown } | undefined;
  const tagState = data.tag as { ids?: unknown } | undefined;

  return {
    taskCount: taskIds.length,
    completedTaskCount,
    projectCount: Array.isArray(projectState?.ids) ? projectState.ids.length : 0,
    tagCount: Array.isArray(tagState?.ids) ? tagState.ids.length : 0,
    appVersion,
  };
};

const asChunkedStream = (bytes: Uint8Array): AsyncIterable<Uint8Array> => ({
  async *[Symbol.asyncIterator]() {
    for (let offset = 0; offset < bytes.byteLength; offset += ASSET_WRITE_CHUNK_BYTES) {
      const end = Math.min(bytes.byteLength, offset + ASSET_WRITE_CHUNK_BYTES);
      yield bytes.subarray(offset, end);
    }
  },
});

const readAssetUtf8 = async (
  assets: Pick<NimiLocalAppAssetsClient, 'read'>,
  relativePath: string,
): Promise<Uint8Array> => {
  const result = await assets.read({ relativePath });
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of result.body) {
    chunks.push(chunk);
    total += chunk.byteLength;
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
};

const parseEnvelope = (raw: unknown): NimiBackupEnvelope => {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Invalid Nimi PC backup document.');
  }
  const candidate = raw as Partial<NimiBackupEnvelope>;
  if (candidate.format !== 'super-productivity.nimi-backup/v1') {
    throw new Error('Unsupported Nimi PC backup format.');
  }
  if (candidate.storageMode !== 'inline' && candidate.storageMode !== 'asset-overflow') {
    throw new Error('Unsupported Nimi PC backup storage mode.');
  }
  return candidate as NimiBackupEnvelope;
};

export const inspectRemoteNimiBackup = async (
  storage: NimiPcStorageSurface,
): Promise<NimiInspectRemoteResult> => {
  let doc: { value: unknown; sizeBytes: number };
  try {
    doc = await storage.readJson(NIMI_BACKUP_JSON_PATH);
  } catch (error) {
    if (isNimiStorageNotFoundError(error)) {
      return { found: false };
    }
    throw error;
  }

  const envelope = parseEnvelope(doc.value);
  return {
    found: true,
    storageMode: envelope.storageMode,
    savedAt: envelope.savedAt,
    sizeBytes: envelope.sizeBytes,
    sha256: envelope.sha256,
    summary: envelope.summary,
    ...(envelope.storageMode === 'asset-overflow'
      ? { assetPath: envelope.assetPath }
      : {}),
  };
};

export const saveBackupToNimiPc = async (
  storage: NimiPcStorageSurface,
  backupPayload: Record<string, unknown>,
  options?: {
    readonly appVersion?: string;
    readonly now?: string;
    readonly overflowThresholdBytes?: number;
  },
): Promise<NimiRemoteBackupMeta> => {
  const normalizedBackup = normalizeNimiJsonValue(backupPayload);
  const serializedBackup = JSON.stringify(normalizedBackup);
  const backupBytes = new TextEncoder().encode(serializedBackup);
  const sha256 = await computePrefixedSha256(backupBytes);
  const savedAt = options?.now ?? new Date().toISOString();
  const summary = summarizeSuperProductivityBackup(
    normalizedBackup as Record<string, unknown>,
    options?.appVersion ?? '20.3.2',
  );
  const threshold = options?.overflowThresholdBytes ?? NIMI_JSON_OVERFLOW_BYTES;

  if (backupBytes.byteLength > threshold) {
    const assetRecord = await storage.assets.write({
      relativePath: NIMI_BACKUP_ASSET_PATH,
      body:
        backupBytes.byteLength > ASSET_WRITE_CHUNK_BYTES
          ? asChunkedStream(backupBytes)
          : backupBytes,
      mediaType: 'application/json',
      overwrite: true,
    });
    if (
      assetRecord.sha256 !== sha256 ||
      assetRecord.sizeBytes !== backupBytes.byteLength
    ) {
      throw new Error(
        `Nimi PC asset verification failed: expected ${sha256} ` +
          `(${backupBytes.byteLength} B), got ${assetRecord.sha256} ` +
          `(${assetRecord.sizeBytes} B).`,
      );
    }

    const pointerEnvelope: NimiOverflowBackupEnvelope = {
      format: 'super-productivity.nimi-backup/v1',
      storageMode: 'asset-overflow',
      assetPath: NIMI_BACKUP_ASSET_PATH,
      savedAt,
      sizeBytes: backupBytes.byteLength,
      sha256,
      summary,
    };
    await storage.writeJson(
      NIMI_BACKUP_JSON_PATH,
      normalizeNimiJsonValue(pointerEnvelope),
    );
    return {
      found: true,
      storageMode: 'asset-overflow',
      assetPath: NIMI_BACKUP_ASSET_PATH,
      savedAt,
      sizeBytes: backupBytes.byteLength,
      sha256,
      summary,
    };
  }

  const inlineEnvelope: NimiInlineBackupEnvelope = {
    format: 'super-productivity.nimi-backup/v1',
    storageMode: 'inline',
    savedAt,
    sizeBytes: backupBytes.byteLength,
    sha256,
    summary,
    backup: normalizedBackup,
  };
  await storage.writeJson(NIMI_BACKUP_JSON_PATH, normalizeNimiJsonValue(inlineEnvelope));
  return {
    found: true,
    storageMode: 'inline',
    savedAt,
    sizeBytes: backupBytes.byteLength,
    sha256,
    summary,
  };
};

export const readBackupFromNimiPc = async (
  storage: NimiPcStorageSurface,
): Promise<NimiReadRemoteBackupResult> => {
  let doc: { value: unknown; sizeBytes: number };
  try {
    doc = await storage.readJson(NIMI_BACKUP_JSON_PATH);
  } catch (error) {
    if (isNimiStorageNotFoundError(error)) {
      return { found: false };
    }
    throw error;
  }

  const envelope = parseEnvelope(doc.value);
  const meta: NimiRemoteBackupMeta = {
    found: true,
    storageMode: envelope.storageMode,
    savedAt: envelope.savedAt,
    sizeBytes: envelope.sizeBytes,
    sha256: envelope.sha256,
    summary: envelope.summary,
    ...(envelope.storageMode === 'asset-overflow'
      ? { assetPath: envelope.assetPath }
      : {}),
  };

  if (envelope.storageMode === 'inline') {
    if (
      !envelope.backup ||
      typeof envelope.backup !== 'object' ||
      Array.isArray(envelope.backup)
    ) {
      throw new Error('Corrupted inline Nimi PC backup payload.');
    }
    return {
      found: true,
      meta,
      backup: envelope.backup as Record<string, unknown>,
    };
  }

  let assetBytes: Uint8Array;
  try {
    assetBytes = await readAssetUtf8(storage.assets, envelope.assetPath);
  } catch (error) {
    if (isNimiStorageNotFoundError(error)) {
      throw new Error(
        `Nimi PC backup asset (${envelope.assetPath}) was not found. Save a fresh backup from this device.`,
      );
    }
    throw error;
  }

  const actualSha = await computePrefixedSha256(assetBytes);
  if (envelope.sha256 && actualSha !== envelope.sha256) {
    throw new Error(
      `Nimi PC backup integrity mismatch: expected ${envelope.sha256}, got ${actualSha}.`,
    );
  }

  const parsed = JSON.parse(new TextDecoder().decode(assetBytes)) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Corrupted Nimi PC asset backup payload.');
  }
  return {
    found: true,
    meta,
    backup: parsed as Record<string, unknown>,
  };
};

const extractTaskEntities = (
  backup: Record<string, unknown>,
): Record<string, Record<string, unknown>> => {
  const data =
    backup && typeof backup.data === 'object' && backup.data !== null
      ? (backup.data as Record<string, unknown>)
      : backup;
  const taskState = data.task as
    { entities?: Record<string, Record<string, unknown> | undefined> } | undefined;
  const entities = taskState?.entities;
  if (!entities || typeof entities !== 'object') {
    return {};
  }
  const out: Record<string, Record<string, unknown>> = {};
  for (const [id, entity] of Object.entries(entities)) {
    if (entity && typeof entity === 'object') {
      out[id] = entity;
    }
  }
  return out;
};

const canonicalTaskFingerprint = (task: Record<string, unknown>): string =>
  JSON.stringify({
    title: task.title ?? '',
    notes: task.notes ?? '',
    isDone: Boolean(task.isDone),
    timeEstimate: task.timeEstimate ?? 0,
    timeSpent: task.timeSpent ?? 0,
    dueDay: task.dueDay ?? null,
    subTaskIds: Array.isArray(task.subTaskIds) ? task.subTaskIds : [],
    tagIds: Array.isArray(task.tagIds) ? task.tagIds : [],
    projectId: task.projectId ?? null,
  });

/**
 * Compares two Super Productivity backups at the task-entity level so cross-device
 * save conflicts can explicitly report same-task edits before overwriting.
 */
export const summarizeBackupTaskConflicts = (
  localBackup: Record<string, unknown>,
  remoteBackup: Record<string, unknown>,
): NimiBackupConflictSummary => {
  const localEntities = extractTaskEntities(localBackup);
  const remoteEntities = extractTaskEntities(remoteBackup);
  const conflictingTaskTitles: string[] = [];
  let localOnlyTaskCount = 0;
  let remoteOnlyTaskCount = 0;

  for (const [id, localTask] of Object.entries(localEntities)) {
    const remoteTask = remoteEntities[id];
    if (!remoteTask) {
      localOnlyTaskCount += 1;
      continue;
    }
    if (canonicalTaskFingerprint(localTask) !== canonicalTaskFingerprint(remoteTask)) {
      const title =
        (typeof localTask.title === 'string' && localTask.title.trim()) ||
        (typeof remoteTask.title === 'string' && remoteTask.title.trim()) ||
        id;
      conflictingTaskTitles.push(title);
    }
  }

  for (const id of Object.keys(remoteEntities)) {
    if (!localEntities[id]) {
      remoteOnlyTaskCount += 1;
    }
  }

  return {
    sameTaskConflictCount: conflictingTaskTitles.length,
    conflictingTaskTitles: conflictingTaskTitles.slice(0, 10),
    localOnlyTaskCount,
    remoteOnlyTaskCount,
  };
};

/**
 * Preserves the superseded remote backup under `super-productivity/v1/conflicts/`
 * before an explicit conflict overwrite so cross-device task edits remain recoverable.
 */
export const preserveSupersededRemoteBackup = async (
  storage: NimiPcStorageSurface,
  remoteBackup: Record<string, unknown>,
  remoteMeta: NimiRemoteBackupMeta,
  now = new Date().toISOString(),
): Promise<string> => {
  const normalized = normalizeNimiJsonValue(remoteBackup);
  const bytes = new TextEncoder().encode(JSON.stringify(normalized));
  const sha = remoteMeta.sha256 || (await computePrefixedSha256(bytes));
  const shortSha = sha.replace(/^sha256:/u, '').slice(0, 12) || 'backup';
  const stamp = now.replace(/[^0-9]/gu, '').slice(0, 14);
  const conflictPath = `${NIMI_BACKUP_CONFLICT_PREFIX}remote-${stamp}-${shortSha}.json`;
  await storage.assets.write({
    relativePath: conflictPath,
    body: bytes.byteLength > ASSET_WRITE_CHUNK_BYTES ? asChunkedStream(bytes) : bytes,
    mediaType: 'application/json',
    overwrite: true,
  });
  return conflictPath;
};

export interface NimiSyncActionResult {
  readonly ok: boolean;
  readonly connectionRequired?: boolean;
  readonly conflict?: boolean;
  readonly conflictSummary?: NimiBackupConflictSummary;
  readonly conflictCopyPath?: string;
  readonly remoteFound?: boolean;
  readonly meta?: NimiRemoteBackupMeta | null;
  readonly message?: string;
}

export interface NimiPcSyncRuntimeDeps {
  readonly requireRuntime: (
    options: NimiRequireRuntimeOptions,
  ) => Promise<NimiRequireRuntimeResult>;
  readonly getShell: () => Pick<NimiShellElement, 'snapshot'> | null;
  readonly getSessionState: () => NimiScopeStalenessState;
}

export const executeCheckRemoteNimiBackup = async (
  deps: NimiPcSyncRuntimeDeps & {
    readonly silent?: boolean;
    readonly onChecked?: (meta: NimiRemoteBackupMeta | null) => void;
  },
): Promise<NimiSyncActionResult> => {
  const guard = await deps.requireRuntime({
    feature: 'Nimi PC Sync',
    action: 'storage',
    ...(deps.silent !== undefined ? { silent: deps.silent } : {}),
  });
  if (!guard.ok) {
    if (isNimiConnectionRequiredResult(guard)) {
      return { ok: false, connectionRequired: true };
    }
    return { ok: false, message: 'Nimi PC storage is currently unavailable.' };
  }

  const capturedViewKey = resolveStableViewKey(deps.getShell(), guard.scope);
  if (capturedViewKey === null) {
    return { ok: false, connectionRequired: true };
  }
  try {
    const inspected = await inspectRemoteNimiBackup(guard.scope.client.storage);
    if (isNimiScopeStale(guard.scope, deps.getSessionState(), capturedViewKey)) {
      return { ok: false, connectionRequired: true };
    }
    const meta = inspected.found ? inspected : null;
    deps.onChecked?.(meta);
    return {
      ok: true,
      remoteFound: inspected.found,
      meta,
    };
  } catch (error) {
    const msg =
      error instanceof Error ? error.message : 'Failed to inspect Nimi PC backup.';
    return { ok: false, message: msg };
  }
};

export const executeSaveBackupToNimiPc = async (
  deps: NimiPcSyncRuntimeDeps & {
    readonly flushTimer?: () => void;
    readonly loadCompleteBackup: () => Promise<Record<string, unknown>>;
    readonly appVersion?: string;
    readonly overflowThresholdBytes?: number;
    readonly expectedRemoteSha256?: string | null;
    readonly forceOverwrite?: boolean;
    readonly onConflict?: (
      remoteMeta: NimiRemoteBackupMeta,
      summary?: NimiBackupConflictSummary,
    ) => void;
    readonly onSaved?: (meta: NimiRemoteBackupMeta) => void;
  },
): Promise<NimiSyncActionResult> => {
  const guard = await deps.requireRuntime({
    feature: 'Save Backup to Nimi PC',
    action: 'storage',
  });
  if (!guard.ok) {
    if (isNimiConnectionRequiredResult(guard)) {
      return { ok: false, connectionRequired: true };
    }
    return { ok: false, message: 'Nimi PC storage is currently unavailable.' };
  }

  const capturedViewKey = resolveStableViewKey(deps.getShell(), guard.scope);
  if (capturedViewKey === null) {
    return { ok: false, connectionRequired: true };
  }
  try {
    deps.flushTimer?.();
    const completeBackup = await deps.loadCompleteBackup();
    if (isNimiScopeStale(guard.scope, deps.getSessionState(), capturedViewKey)) {
      return { ok: false, connectionRequired: true };
    }

    if (deps.expectedRemoteSha256 !== undefined && !deps.forceOverwrite) {
      const currentRemote = await inspectRemoteNimiBackup(guard.scope.client.storage);
      if (isNimiScopeStale(guard.scope, deps.getSessionState(), capturedViewKey)) {
        return { ok: false, connectionRequired: true };
      }
      if (currentRemote.found && currentRemote.sha256 !== deps.expectedRemoteSha256) {
        let conflictSummary: NimiBackupConflictSummary | undefined;
        try {
          const remoteFull = await readBackupFromNimiPc(guard.scope.client.storage);
          if (remoteFull.found) {
            conflictSummary = summarizeBackupTaskConflicts(
              completeBackup,
              remoteFull.backup,
            );
          }
        } catch {
          // Best-effort task diff; conflict gate still fails closed.
        }
        if (isNimiScopeStale(guard.scope, deps.getSessionState(), capturedViewKey)) {
          return { ok: false, connectionRequired: true };
        }
        deps.onConflict?.(currentRemote, conflictSummary);
        return {
          ok: false,
          conflict: true,
          ...(conflictSummary ? { conflictSummary } : {}),
          remoteFound: true,
          meta: currentRemote,
          message:
            'A different backup already exists on Nimi PC from another session or device. Choose to overwrite (preserving a remote conflict copy) or restore the Nimi PC backup instead.',
        };
      }
    }

    let conflictCopyPath: string | undefined;
    if (deps.forceOverwrite) {
      try {
        const existingRemote = await readBackupFromNimiPc(guard.scope.client.storage);
        if (isNimiScopeStale(guard.scope, deps.getSessionState(), capturedViewKey)) {
          return { ok: false, connectionRequired: true };
        }
        if (existingRemote.found) {
          conflictCopyPath = await preserveSupersededRemoteBackup(
            guard.scope.client.storage,
            existingRemote.backup,
            existingRemote.meta,
          );
        }
      } catch {
        // If existing remote cannot be read/preserved, proceed with explicit overwrite only if scope is still valid.
      }
      if (isNimiScopeStale(guard.scope, deps.getSessionState(), capturedViewKey)) {
        return { ok: false, connectionRequired: true };
      }
    }

    const savedMeta = await saveBackupToNimiPc(
      guard.scope.client.storage,
      completeBackup,
      {
        appVersion: deps.appVersion,
        overflowThresholdBytes: deps.overflowThresholdBytes ?? NIMI_JSON_OVERFLOW_BYTES,
      },
    );
    if (isNimiScopeStale(guard.scope, deps.getSessionState(), capturedViewKey)) {
      return { ok: false, connectionRequired: true };
    }
    deps.onSaved?.(savedMeta);
    return {
      ok: true,
      remoteFound: true,
      meta: savedMeta,
      ...(conflictCopyPath ? { conflictCopyPath } : {}),
    };
  } catch (error) {
    const msg =
      error instanceof Error ? error.message : 'Failed to save backup to Nimi PC.';
    return { ok: false, message: msg };
  }
};

export const executeRestoreBackupFromNimiPc = async (
  deps: NimiPcSyncRuntimeDeps & {
    readonly importCompleteBackup: (backup: Record<string, unknown>) => Promise<void>;
    readonly onEmptyRemote?: () => void;
    readonly onRestored?: (meta: NimiRemoteBackupMeta) => void;
  },
): Promise<NimiSyncActionResult> => {
  const guard = await deps.requireRuntime({
    feature: 'Restore Backup from Nimi PC',
    action: 'storage',
  });
  if (!guard.ok) {
    if (isNimiConnectionRequiredResult(guard)) {
      return { ok: false, connectionRequired: true };
    }
    return { ok: false, message: 'Nimi PC storage is currently unavailable.' };
  }

  const capturedViewKey = resolveStableViewKey(deps.getShell(), guard.scope);
  if (capturedViewKey === null) {
    return { ok: false, connectionRequired: true };
  }
  try {
    const remote = await readBackupFromNimiPc(guard.scope.client.storage);
    if (isNimiScopeStale(guard.scope, deps.getSessionState(), capturedViewKey)) {
      return { ok: false, connectionRequired: true };
    }
    if (!remote.found) {
      deps.onEmptyRemote?.();
      return {
        ok: true,
        remoteFound: false,
        meta: null,
        message: 'No backup found on your Nimi PC yet.',
      };
    }

    await deps.importCompleteBackup(remote.backup);
    if (!isNimiScopeStale(guard.scope, deps.getSessionState(), capturedViewKey)) {
      deps.onRestored?.(remote.meta);
    }
    return {
      ok: true,
      remoteFound: true,
      meta: remote.meta,
    };
  } catch (error) {
    const msg =
      error instanceof Error ? error.message : 'Failed to restore backup from Nimi PC.';
    return { ok: false, message: msg };
  }
};

/**
 * Session-scoped metadata cache contract shared by `NimiPcSyncService` and unit tests.
 *
 * `remoteBackupMeta` reflects the latest inspected remote metadata for UI display,
 * while `lastSyncedRemoteSha256` tracks ONLY the SHA-256 of the backup this session
 * explicitly saved or restored — NEVER overwritten on `checkRemoteBackup` or
 * `onConflict`, so cancelling a conflict or checking remote can never bypass the
 * cross-device conflict gate.
 */
export interface NimiPcSyncSessionCache {
  readonly getLastSyncedRemoteSha256: () => string | null;
  readonly setRemoteBackupChecked: (checked: boolean) => void;
  readonly setRemoteBackupMeta: (meta: NimiRemoteBackupMeta | null) => void;
  readonly setLastConfirmedSyncAt: (iso: string | null) => void;
  readonly setLastSyncedRemoteSha256: (sha256: string | null) => void;
}

export const checkRemoteNimiBackupWithSessionCache = async (
  cache: NimiPcSyncSessionCache,
  deps: NimiPcSyncRuntimeDeps & {
    readonly silent?: boolean;
  },
): Promise<NimiSyncActionResult> =>
  executeCheckRemoteNimiBackup({
    ...deps,
    onChecked: (meta) => {
      cache.setRemoteBackupChecked(true);
      cache.setRemoteBackupMeta(meta);
    },
  });

export const saveBackupToNimiPcWithSessionCache = async (
  cache: NimiPcSyncSessionCache,
  deps: NimiPcSyncRuntimeDeps & {
    readonly flushTimer?: () => void;
    readonly loadCompleteBackup: () => Promise<Record<string, unknown>>;
    readonly appVersion?: string;
    readonly overflowThresholdBytes?: number;
    readonly forceOverwrite?: boolean;
  },
): Promise<NimiSyncActionResult> =>
  executeSaveBackupToNimiPc({
    ...deps,
    expectedRemoteSha256: cache.getLastSyncedRemoteSha256(),
    onConflict: (remoteMeta) => {
      cache.setRemoteBackupChecked(true);
      cache.setRemoteBackupMeta(remoteMeta);
    },
    onSaved: (savedMeta) => {
      cache.setRemoteBackupChecked(true);
      cache.setRemoteBackupMeta(savedMeta);
      cache.setLastConfirmedSyncAt(savedMeta.savedAt);
      cache.setLastSyncedRemoteSha256(savedMeta.sha256);
    },
  });

export const restoreBackupFromNimiPcWithSessionCache = async (
  cache: NimiPcSyncSessionCache,
  deps: NimiPcSyncRuntimeDeps & {
    readonly importCompleteBackup: (backup: Record<string, unknown>) => Promise<void>;
  },
): Promise<NimiSyncActionResult> =>
  executeRestoreBackupFromNimiPc({
    ...deps,
    onEmptyRemote: () => {
      cache.setRemoteBackupChecked(true);
      cache.setRemoteBackupMeta(null);
    },
    onRestored: (meta) => {
      cache.setRemoteBackupChecked(true);
      cache.setRemoteBackupMeta(meta);
      cache.setLastConfirmedSyncAt(new Date().toISOString());
      cache.setLastSyncedRemoteSha256(meta.sha256);
    },
  });
