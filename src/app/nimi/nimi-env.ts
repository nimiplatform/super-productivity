import {
  getNimiShell,
  isNimiConnectionRequiredResult,
  isNimiSlotReady,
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

export const getActiveNimiShell = (): NimiShellElement | null => getNimiShell();

export const waitForActiveNimiShell = async (
  timeoutMs = 5000,
): Promise<NimiShellElement | null> => {
  try {
    return await waitForNimiShell({ timeoutMs });
  } catch {
    return getNimiShell();
  }
};

export const getPassiveNimiScope = (): NimiAppScope | null =>
  getNimiShell()?.scope ?? null;

export const isNimiSlotConfigured = (
  slotId: string = NIMI_COACH_SLOT_ID,
  shell: NimiShellElement | null = getActiveNimiShell(),
): boolean => {
  if (!shell || typeof shell.getSlotState !== 'function') {
    return false;
  }
  return isNimiSlotReady(shell.getSlotState(slotId));
};

export const guardNimiAction = async (options: {
  feature: string;
  action: NimiRequireRuntimeAction;
  slotId?: string;
  silent?: boolean;
}): Promise<NimiRequireRuntimeResult> =>
  requireNimiRuntime({
    feature: options.feature,
    action: options.action,
    ...(options.slotId ? { slotId: options.slotId } : {}),
    ...(options.silent !== undefined ? { silent: options.silent } : {}),
  });

export { isNimiConnectionRequiredResult, isNimiSlotReady };
