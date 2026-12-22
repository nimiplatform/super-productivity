import {
  isNimiConnectionRequiredResult,
  type NimiRequireRuntimeOptions,
  type NimiRequireRuntimeResult,
} from '@nimiplatform/app-shell';
import type { NimiLocalAppTextMessage } from '@nimiplatform/sdk/app';

export const COACH_SLOT_ID = 'coach' as const;

export interface CoachTaskSnapshot {
  readonly id: string;
  readonly title: string;
  readonly projectName: string;
  readonly isDone: boolean;
  readonly isToday: boolean;
  readonly timeEstimateMinutes: number;
  readonly timeSpentTodayMinutes: number;
  readonly totalTimeSpentMinutes: number;
  readonly subTaskTitles: readonly string[];
  readonly notes?: string;
}

export interface SuggestedSubtask {
  readonly title: string;
  readonly estimateMinutes: number;
}

export interface TimeboxSlotSuggestion {
  readonly timeRange: string;
  readonly title: string;
  readonly taskId?: string;
  readonly focusTip?: string;
}

export interface DailyTimeboxPlan {
  readonly topThree: readonly {
    readonly title: string;
    readonly taskId?: string;
    readonly estimateMinutes: number;
    readonly reason: string;
  }[];
  readonly schedule: readonly TimeboxSlotSuggestion[];
  readonly coachNote: string;
  readonly rawText: string;
}

export interface CoachStreamResult {
  readonly ok: boolean;
  readonly text: string;
  readonly connectionRequired?: boolean;
  readonly cancelled?: boolean;
  readonly cancelReason?: string;
  readonly errorMessage?: string;
  readonly reasonCode?: string;
}

export type RequireRuntimeFn = (
  options: NimiRequireRuntimeOptions,
) => Promise<NimiRequireRuntimeResult>;

export interface StreamCoachTurnInput {
  readonly feature: string;
  readonly messages: readonly NimiLocalAppTextMessage[];
  readonly temperature?: number;
  readonly maxTokens?: number;
  readonly signal?: AbortSignal;
  readonly onDelta?: (delta: string, accumulated: string) => void;
  readonly requireRuntime: RequireRuntimeFn;
}

/**
 * Executes a streaming `text.generate` call through the declared `coach` slot.
 *
 * - Validates Nimi connection and slot readiness on demand via `requireRuntime`.
 * - Returns `{ ok: false, connectionRequired: true }` without error noise when
 *   Nimi Center opens to guide the user.
 * - Wires both caller `AbortSignal` and `scope.signal` to `stream.cancel()`.
 */
export const streamCoachTurn = async (
  input: StreamCoachTurnInput,
): Promise<CoachStreamResult> => {
  const guard = await input.requireRuntime({
    feature: input.feature,
    action: 'ai',
    slotId: COACH_SLOT_ID,
  });
  if (!guard.ok) {
    if (isNimiConnectionRequiredResult(guard)) {
      return {
        ok: false,
        text: '',
        connectionRequired: true,
        reasonCode: guard.reasonCode,
      };
    }
    return {
      ok: false,
      text: '',
      errorMessage: 'Nimi Runtime is unavailable.',
    };
  }

  const scope = guard.scope;
  const resolveAbortReason = (): string => {
    const raw = input.signal?.aborted ? input.signal.reason : scope.signal.reason;
    return typeof raw === 'string' && raw.trim() ? raw.trim() : 'cancelled';
  };
  if (input.signal?.aborted || scope.signal.aborted) {
    return {
      ok: false,
      text: '',
      cancelled: true,
      cancelReason: resolveAbortReason(),
    };
  }

  let accumulated = '';
  let cancelled = false;
  let cancelReason: string | undefined;
  let cancelStream: (() => Promise<void>) | null = null;
  let streamCancelInvoked = false;
  let resolveAborted!: () => void;
  const abortedPromise = new Promise<'aborted'>((resolve) => {
    resolveAborted = () => resolve('aborted');
  });

  const invokeStreamCancelOnce = (): void => {
    if (streamCancelInvoked || !cancelStream) {
      return;
    }
    streamCancelInvoked = true;
    void cancelStream().catch(() => undefined);
  };

  const triggerCancel = (): void => {
    if (cancelled) {
      return;
    }
    cancelled = true;
    cancelReason = resolveAbortReason();
    resolveAborted();
    invokeStreamCancelOnce();
  };

  input.signal?.addEventListener('abort', triggerCancel, { once: true });
  scope.signal.addEventListener('abort', triggerCancel, { once: true });

  try {
    const streamPromise = scope.client.ai.text.streamTurn({
      selection: { slotId: COACH_SLOT_ID },
      messages: [...input.messages],
      temperature: input.temperature ?? 0.35,
      maxTokens: input.maxTokens ?? 1200,
    });
    const streamOrAbort = await Promise.race([streamPromise, abortedPromise]);
    if (
      streamOrAbort === 'aborted' ||
      cancelled ||
      input.signal?.aborted ||
      scope.signal.aborted
    ) {
      // Ensure late-resolving stream is cancelled so no remote generation leaks.
      void streamPromise.then((lateStream) => lateStream.cancel()).catch(() => undefined);
      return {
        ok: false,
        text: accumulated,
        cancelled: true,
        cancelReason: cancelReason ?? resolveAbortReason(),
      };
    }

    const stream = streamOrAbort;
    cancelStream = () => stream.cancel();

    if (cancelled || input.signal?.aborted || scope.signal.aborted) {
      invokeStreamCancelOnce();
      return {
        ok: false,
        text: accumulated,
        cancelled: true,
        cancelReason: cancelReason ?? resolveAbortReason(),
      };
    }

    let sawTerminal = false;
    const iterator = stream[Symbol.asyncIterator]();
    while (true) {
      const nextOrAbort = await Promise.race([iterator.next(), abortedPromise]);
      if (
        nextOrAbort === 'aborted' ||
        cancelled ||
        input.signal?.aborted ||
        scope.signal.aborted
      ) {
        invokeStreamCancelOnce();
        return {
          ok: false,
          text: accumulated,
          cancelled: true,
          cancelReason: cancelReason ?? resolveAbortReason(),
        };
      }
      if (nextOrAbort.done) {
        break;
      }
      const event = nextOrAbort.value;
      if (event.type === 'delta') {
        accumulated += event.text;
        input.onDelta?.(event.text, accumulated);
      } else if (event.type === 'completed') {
        sawTerminal = true;
        break;
      } else if (event.type === 'failed') {
        sawTerminal = true;
        const msg = event.actionHint
          ? `${event.reasonCode}: ${event.actionHint}`
          : `AI Coach request failed (${event.reasonCode}).`;
        return {
          ok: false,
          text: accumulated,
          errorMessage: msg,
          reasonCode: event.reasonCode,
        };
      }
    }

    if (!sawTerminal && !accumulated.trim()) {
      return {
        ok: false,
        text: accumulated,
        errorMessage: 'AI Coach stream ended without a response.',
      };
    }

    return { ok: true, text: accumulated.trim() };
  } catch (error) {
    if (cancelled || input.signal?.aborted || scope.signal.aborted) {
      return {
        ok: false,
        text: accumulated,
        cancelled: true,
        cancelReason: cancelReason ?? resolveAbortReason(),
      };
    }
    const message = error instanceof Error ? error.message : 'AI Coach execution failed.';
    return {
      ok: false,
      text: accumulated,
      errorMessage: message,
    };
  } finally {
    input.signal?.removeEventListener('abort', triggerCancel);
    scope.signal.removeEventListener('abort', triggerCancel);
  }
};

export const buildTaskBreakdownMessages = (params: {
  readonly taskTitle: string;
  readonly notes?: string;
  readonly existingSubtasks?: readonly string[];
  readonly extraContext?: string;
}): readonly NimiLocalAppTextMessage[] => {
  const details: string[] = [`Task: ${params.taskTitle.trim()}`];
  if (params.notes?.trim()) {
    details.push(`Notes: ${params.notes.trim().slice(0, 600)}`);
  }
  if (params.existingSubtasks && params.existingSubtasks.length > 0) {
    details.push(
      `Existing subtasks (do not duplicate): ${params.existingSubtasks.join('; ')}`,
    );
  }
  if (params.extraContext?.trim()) {
    details.push(`Additional context: ${params.extraContext.trim().slice(0, 400)}`);
  }

  return [
    {
      role: 'system',
      text: [
        'You are a pragmatic GTD & Pomodoro productivity coach inside Super Productivity.',
        'Break the user task into 3 to 7 concrete, verb-led next-action subtasks with realistic time estimates in minutes (5 to 90 min each).',
        'Respond ONLY with a valid JSON object matching this exact shape (no markdown commentary outside the JSON):',
        '{"subtasks":[{"title":"Actionable step","estimateMinutes":25}]}',
      ].join('\n'),
    },
    {
      role: 'user',
      text: details.join('\n'),
    },
  ];
};

export const parseSuggestedSubtasks = (rawText: string): SuggestedSubtask[] => {
  const jsonCandidate = extractJsonObjectText(rawText);
  if (jsonCandidate) {
    try {
      const parsed = JSON.parse(jsonCandidate) as {
        subtasks?: Array<{
          title?: unknown;
          estimateMinutes?: unknown;
          minutes?: unknown;
        }>;
      };
      if (Array.isArray(parsed?.subtasks)) {
        const cleaned = parsed.subtasks
          .map((item) => {
            const title = typeof item?.title === 'string' ? item.title.trim() : '';
            const rawMinutes =
              typeof item?.estimateMinutes === 'number'
                ? item.estimateMinutes
                : typeof item?.minutes === 'number'
                  ? item.minutes
                  : Number(item?.estimateMinutes ?? item?.minutes ?? 25);
            const estimateMinutes = clampMinutes(rawMinutes);
            return title ? { title, estimateMinutes } : null;
          })
          .filter((item): item is SuggestedSubtask => item !== null);
        if (cleaned.length > 0) {
          return cleaned.slice(0, 12);
        }
      }
    } catch {
      // Fall through to resilient line parser below.
    }
  }

  // Fallback parser for bullet/numbered markdown lines from compact local models.
  const results: SuggestedSubtask[] = [];
  for (const rawLine of rawText.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('{') || line.startsWith('}') || line.startsWith('```')) {
      continue;
    }
    const bulletMatch = /^(?:[-*•]|\d+[.)])\s+(.+)$/u.exec(line);
    if (!bulletMatch) {
      continue;
    }
    let title = bulletMatch[1].trim();
    let estimateMinutes = 25;
    const minMatch = /\(?(\d{1,3})\s*(?:min|mins|minutes|m|分钟)\)?$/iu.exec(title);
    if (minMatch) {
      estimateMinutes = clampMinutes(Number(minMatch[1]));
      title = title
        .slice(0, minMatch.index)
        .replace(/[-–—:,]\s*$/u, '')
        .trim();
    }
    title = title.replace(/^\*\*|\*\*$/gu, '').trim();
    if (title.length >= 2) {
      results.push({ title, estimateMinutes });
    }
  }
  return results.slice(0, 12);
};

export const buildDailyTimeboxMessages = (params: {
  readonly todayDate: string;
  readonly availableHours: number;
  readonly startTime: string;
  readonly tasks: readonly CoachTaskSnapshot[];
  readonly focusGoal?: string;
}): readonly NimiLocalAppTextMessage[] => {
  const undone = params.tasks.filter((t) => !t.isDone).slice(0, 40);
  const taskLines = undone.map((t) => {
    const bucket = t.isToday ? 'TODAY' : 'BACKLOG';
    const est = t.timeEstimateMinutes > 0 ? `${t.timeEstimateMinutes}m` : 'unestimated';
    return `- [${t.id}] (${bucket} | ${t.projectName} | est: ${est}) ${t.title}`;
  });

  const userLines = [
    `Date: ${params.todayDate}`,
    `Available focused time: ${params.availableHours} hours starting around ${params.startTime}`,
    ...(params.focusGoal?.trim()
      ? [`User priority note: ${params.focusGoal.trim()}`]
      : []),
    '',
    'Current undone tasks:',
    ...(taskLines.length > 0
      ? taskLines
      : ['- (No tasks yet — propose 3 starter focus blocks)']),
  ];

  return [
    {
      role: 'system',
      text: [
        'You are a focused GTD & Timeboxing daily planner inside Super Productivity.',
        'Pick a realistic Today Top-3 from the user tasks (preferring existing task IDs when relevant) and design a timeboxed schedule with breaks.',
        'Respond ONLY with a valid JSON object matching this exact shape:',
        '{"topThree":[{"taskId":"optional-id","title":"Task title","estimateMinutes":45,"reason":"Why it matters today"}],"schedule":[{"timeRange":"09:00-09:50","taskId":"optional-id","title":"Deep work block","focusTip":"Short tip"}],"coachNote":"One concise note about scope realism or what to defer."}',
      ].join('\n'),
    },
    {
      role: 'user',
      text: userLines.join('\n'),
    },
  ];
};

export const parseDailyTimeboxPlan = (
  rawText: string,
  knownTaskIds: ReadonlySet<string>,
): DailyTimeboxPlan => {
  const jsonCandidate = extractJsonObjectText(rawText);
  if (jsonCandidate) {
    try {
      const parsed = JSON.parse(jsonCandidate) as {
        topThree?: Array<{
          taskId?: unknown;
          title?: unknown;
          estimateMinutes?: unknown;
          reason?: unknown;
        }>;
        schedule?: Array<{
          timeRange?: unknown;
          taskId?: unknown;
          title?: unknown;
          focusTip?: unknown;
        }>;
        coachNote?: unknown;
      };
      const topThree = Array.isArray(parsed?.topThree)
        ? parsed.topThree
            .map((entry) => {
              const title = typeof entry?.title === 'string' ? entry.title.trim() : '';
              if (!title) return null;
              const rawId = typeof entry?.taskId === 'string' ? entry.taskId.trim() : '';
              const taskId = rawId && knownTaskIds.has(rawId) ? rawId : undefined;
              return {
                title,
                ...(taskId ? { taskId } : {}),
                estimateMinutes: clampMinutes(Number(entry?.estimateMinutes ?? 30)),
                reason: typeof entry?.reason === 'string' ? entry.reason.trim() : '',
              };
            })
            .filter((item): item is NonNullable<typeof item> => item !== null)
            .slice(0, 5)
        : [];
      const schedule = Array.isArray(parsed?.schedule)
        ? parsed.schedule
            .map((slot) => {
              const timeRange =
                typeof slot?.timeRange === 'string' ? slot.timeRange.trim() : '';
              const title = typeof slot?.title === 'string' ? slot.title.trim() : '';
              if (!title) return null;
              const rawId = typeof slot?.taskId === 'string' ? slot.taskId.trim() : '';
              const taskId = rawId && knownTaskIds.has(rawId) ? rawId : undefined;
              return {
                timeRange: timeRange || 'Block',
                title,
                ...(taskId ? { taskId } : {}),
                ...(typeof slot?.focusTip === 'string' && slot.focusTip.trim()
                  ? { focusTip: slot.focusTip.trim() }
                  : {}),
              };
            })
            .filter((item): item is NonNullable<typeof item> => item !== null)
            .slice(0, 12)
        : [];
      const coachNote =
        typeof parsed?.coachNote === 'string' ? parsed.coachNote.trim() : '';
      if (topThree.length > 0 || schedule.length > 0 || coachNote) {
        return { topThree, schedule, coachNote, rawText };
      }
    } catch {
      // Fall back to raw text display.
    }
  }
  return {
    topThree: [],
    schedule: [],
    coachNote: rawText.trim(),
    rawText,
  };
};

export const buildEveningReflectionMessages = (params: {
  readonly todayDate: string;
  readonly tasks: readonly CoachTaskSnapshot[];
  readonly userNote?: string;
}): readonly NimiLocalAppTextMessage[] => {
  const completedToday = params.tasks.filter(
    (t) => t.isDone && (t.isToday || t.timeSpentTodayMinutes > 0),
  );
  const trackedToday = params.tasks.filter((t) => t.timeSpentTodayMinutes > 0);
  const remainingToday = params.tasks.filter((t) => !t.isDone && t.isToday);
  const totalTrackedMinutes = trackedToday.reduce(
    (sum, t) => sum + t.timeSpentTodayMinutes,
    0,
  );
  const totalEstimatedToday = params.tasks
    .filter((t) => t.isToday)
    .reduce((sum, t) => sum + t.timeEstimateMinutes, 0);

  const lines = [
    `Date: ${params.todayDate}`,
    `Total tracked today: ${totalTrackedMinutes} min (${(totalTrackedMinutes / 60).toFixed(1)} h)`,
    `Total estimated for Today list: ${totalEstimatedToday} min`,
    '',
    `Completed tasks (${completedToday.length}):`,
    ...(completedToday.length > 0
      ? completedToday.map(
          (t) =>
            `- ${t.title} [${t.projectName}] (tracked today: ${t.timeSpentTodayMinutes}m, est: ${t.timeEstimateMinutes}m)`,
        )
      : ['- None completed yet']),
    '',
    `Tracked tasks in progress (${trackedToday.filter((t) => !t.isDone).length}):`,
    ...(trackedToday.filter((t) => !t.isDone).length > 0
      ? trackedToday
          .filter((t) => !t.isDone)
          .map(
            (t) =>
              `- ${t.title} [${t.projectName}] (tracked today: ${t.timeSpentTodayMinutes}m, est: ${t.timeEstimateMinutes}m)`,
          )
      : ['- None']),
    '',
    `Remaining undone Today tasks (${remainingToday.length}):`,
    ...(remainingToday.length > 0
      ? remainingToday
          .slice(0, 15)
          .map((t) => `- ${t.title} [${t.projectName}] (est: ${t.timeEstimateMinutes}m)`)
      : ['- All Today tasks cleared!']),
    ...(params.userNote?.trim()
      ? ['', `User reflection note: ${params.userNote.trim()}`]
      : []),
  ];

  return [
    {
      role: 'system',
      text: [
        'You are a calm, practical end-of-day productivity coach inside Super Productivity.',
        'Write a concise, grounded Markdown evening review strictly based on the tracked time and task data provided (never invent tasks or hours).',
        'Include 3 short sections: (1) Wins & Progress, (2) Time & Estimation Check, and (3) Tomorrow First Step (one concrete 15-minute starter action).',
      ].join('\n'),
    },
    {
      role: 'user',
      text: lines.join('\n'),
    },
  ];
};

const extractJsonObjectText = (raw: string): string | null => {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/iu.exec(raw);
  const source = fenced ? fenced[1].trim() : raw.trim();
  const start = source.indexOf('{');
  const end = source.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) {
    return null;
  }
  return source.slice(start, end + 1);
};

const clampMinutes = (value: number): number => {
  if (!Number.isFinite(value) || value <= 0) {
    return 25;
  }
  return Math.max(5, Math.min(240, Math.round(value)));
};
