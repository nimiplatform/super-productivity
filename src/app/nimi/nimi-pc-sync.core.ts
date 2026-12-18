import type { NimiAppScope } from '@nimiplatform/app-shell';
import type { NimiLocalAppAssetsClient } from '@nimiplatform/sdk/app';
import type { NimiJsonValue } from '@nimiplatform/sdk/contracts';

export const NIMI_BACKUP_JSON_PATH = 'super-productivity/v1/backup.json' as const;
export const NIMI_BACKUP_ASSET_PATH =
  'super-productivity/v1/backup-payload.json' as const;
export const NIMI_JSON_OVERFLOW_BYTES = 200 * 1024;
const ASSET_WRITE_CHUNK_BYTES = 512 * 1024;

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

export type GuestImportPromptDecision =
  'none' | 'prompt-first-upload' | 'prompt-conflict-choice';

/**
 * Normalizes arbitrary JS values into strict JSON-safe `NimiJsonValue`
 * (stripping `undefined` properties, Dates, and non-plain prototypes) before
 * calling `scope.client.storage.writeJson(...)`.
 */
export function normalizeNimiJsonValue<T>(value: T): NimiJsonValue {
  return JSON.parse(JSON.stringify(value)) as NimiJsonValue;
}

/**
 * Matches live Nimi Runtime `BridgeError` (`{ name: 'BridgeError', code: 'not-found', message: 'not-found' }`)
 * as well as HTTP 404 / ENOENT / underscored variants.
 */
export function isNotFoundError(error: unknown): boolean {
  if (!error || typeof error !== 'object') {
    if (typeof error === 'string') {
      const lower = error.toLowerCase();
      return (
        lower.includes('not-found') ||
        lower.includes('not_found') ||
        lower.includes('not found') ||
        lower.includes('enoent')
      );
    }
    return false;
  }
  const record = error as {
    status?: unknown;
    statusCode?: unknown;
    code?: unknown;
    reasonCode?: unknown;
    message?: unknown;
    name?: unknown;
  };
  if (record.status === 404 || record.statusCode === 404) {
    return true;
  }
  const combined = [record.code, record.reasonCode, record.message]
    .filter((part): part is string => typeof part === 'string' && part.length > 0)
    .join(' ')
    .toLowerCase();

  return (
    combined.includes('not-found') ||
    combined.includes('not_found') ||
    combined.includes('not found') ||
    combined.includes('enoent') ||
    combined.includes('no such file')
  );
}

export async function computePrefixedSha256(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await crypto.subtle.digest('SHA-256', copy.buffer);
  const hex = Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
  return `sha256:${hex}`;
}

export function summarizeSuperProductivityBackup(
  backup: Record<string, unknown>,
  appVersion = '20.3.2',
): NimiBackupSummary {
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
}

export function classifyGuestImportPrompt(params: {
  readonly hasNonEmptyGuestData: boolean;
  readonly alreadyPromptedForView: boolean;
  readonly remoteFound: boolean;
}): GuestImportPromptDecision {
  if (!params.hasNonEmptyGuestData || params.alreadyPromptedForView) {
    return 'none';
  }
  return params.remoteFound ? 'prompt-conflict-choice' : 'prompt-first-upload';
}

function asChunkedStream(bytes: Uint8Array): AsyncIterable<Uint8Array> {
  return {
    async *[Symbol.asyncIterator]() {
      for (let offset = 0; offset < bytes.byteLength; offset += ASSET_WRITE_CHUNK_BYTES) {
        const end = Math.min(bytes.byteLength, offset + ASSET_WRITE_CHUNK_BYTES);
        yield bytes.subarray(offset, end);
      }
    },
  };
}

async function readAssetUtf8(
  assets: Pick<NimiLocalAppAssetsClient, 'read'>,
  relativePath: string,
): Promise<Uint8Array> {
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
}

function parseEnvelope(raw: unknown): NimiBackupEnvelope {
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
}

export async function inspectRemoteNimiBackup(
  storage: NimiPcStorageSurface,
): Promise<NimiInspectRemoteResult> {
  let doc: { value: unknown; sizeBytes: number };
  try {
    doc = await storage.readJson(NIMI_BACKUP_JSON_PATH);
  } catch (error) {
    if (isNotFoundError(error)) {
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
}

export async function saveBackupToNimiPc(
  storage: NimiPcStorageSurface,
  backupPayload: Record<string, unknown>,
  options?: {
    readonly appVersion?: string;
    readonly now?: string;
    readonly overflowThresholdBytes?: number;
  },
): Promise<NimiRemoteBackupMeta> {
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
        `Nimi PC asset verification failed: expected ${sha256} (${backupBytes.byteLength} B), got ${assetRecord.sha256} (${assetRecord.sizeBytes} B).`,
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
}

export async function readBackupFromNimiPc(
  storage: NimiPcStorageSurface,
): Promise<NimiReadRemoteBackupResult> {
  let doc: { value: unknown; sizeBytes: number };
  try {
    doc = await storage.readJson(NIMI_BACKUP_JSON_PATH);
  } catch (error) {
    if (isNotFoundError(error)) {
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
    if (isNotFoundError(error)) {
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
}
