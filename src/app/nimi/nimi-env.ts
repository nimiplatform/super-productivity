import {
  getNimiShell,
  isNimiConnectionRequiredResult,
  requireNimiRuntime,
  waitForNimiShell,
  type NimiAppScope,
  type NimiRequireRuntimeAction,
  type NimiRequireRuntimeResult,
  type NimiShellElement,
} from '@nimiplatform/app-shell';

export const NIMI_APP_ID = 'io.github.nimiplatform.super-productivity' as const;
export const NIMI_COACH_SLOT_ID = 'coach' as const;

/**
 * True in this Nimi managed-web / Hosted Web adaptation so Service Workers,
 * external update checks, PWA install banners, and browser-extension bridges
 * stay cleanly disabled with zero console noise.
 */
export const IS_NIMI_APP = true;

export function getActiveNimiShell(): NimiShellElement | null {
  return getNimiShell();
}

export async function waitForActiveNimiShell(
  timeoutMs = 5000,
): Promise<NimiShellElement | null> {
  try {
    return await waitForNimiShell({ timeoutMs });
  } catch {
    return getNimiShell();
  }
}

export function getPassiveNimiScope(): NimiAppScope | null {
  return getNimiShell()?.scope ?? null;
}

export async function guardNimiAction(options: {
  feature: string;
  action: NimiRequireRuntimeAction;
  slotId?: string;
  silent?: boolean;
}): Promise<NimiRequireRuntimeResult> {
  return requireNimiRuntime({
    feature: options.feature,
    action: options.action,
    ...(options.slotId ? { slotId: options.slotId } : {}),
    ...(options.silent !== undefined ? { silent: options.silent } : {}),
  });
}

export { isNimiConnectionRequiredResult };
