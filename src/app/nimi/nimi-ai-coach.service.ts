import { Injectable, inject } from '@angular/core';
import { Store } from '@ngrx/store';
import { firstValueFrom } from 'rxjs';
import { DateService } from '../core/date/date.service';
import { SnackService } from '../core/snack/snack.service';
import { NoteService } from '../features/note/note.service';
import { selectUnarchivedProjects } from '../features/project/store/project.selectors';
import { selectAllTasks } from '../features/tasks/store/task.selectors';
import { TaskService } from '../features/tasks/task.service';
import { selectTodayTaskIds } from '../features/work-context/store/work-context.selectors';
import { environment } from '../../environments/environment';
import { guardNimiAction } from './nimi-env';
import {
  buildDailyTimeboxMessages,
  buildEveningReflectionMessages,
  buildTaskBreakdownMessages,
  parseDailyTimeboxPlan,
  parseSuggestedSubtasks,
  streamCoachTurn,
  type CoachStreamResult,
  type CoachTaskSnapshot,
  type DailyTimeboxPlan,
  type SuggestedSubtask,
} from './nimi-ai-coach.core';
import { NimiSessionService } from './nimi-session.service';

export interface CoachWorkspaceSummary {
  readonly todayDate: string;
  readonly tasks: readonly CoachTaskSnapshot[];
  readonly undoneTodayCount: number;
  readonly completedTodayCount: number;
  readonly backlogUndoneCount: number;
  readonly totalTrackedTodayMinutes: number;
  readonly totalEstimatedTodayMinutes: number;
}

@Injectable({
  providedIn: 'root',
})
export class NimiAiCoachService {
  private readonly _store = inject(Store);
  private readonly _taskService = inject(TaskService);
  private readonly _dateService = inject(DateService);
  private readonly _noteService = inject(NoteService);
  private readonly _snackService = inject(SnackService);
  private readonly _sessionService = inject(NimiSessionService);

  async getWorkspaceSnapshot(): Promise<CoachWorkspaceSummary> {
    const [allTasks, projects, todayIds] = await Promise.all([
      firstValueFrom(this._store.select(selectAllTasks)),
      firstValueFrom(this._store.select(selectUnarchivedProjects)),
      firstValueFrom(this._store.select(selectTodayTaskIds)),
    ]);

    const todayDate = this._dateService.todayStr();
    const todaySet = new Set(todayIds);
    const projectMap = new Map(projects.map((p) => [p.id, p.title]));
    const taskById = new Map(allTasks.map((t) => [t.id, t]));

    // Focus snapshots on top-level tasks so subtask breakdowns and Today planning stay clean.
    const topLevelTasks = allTasks.filter((t) => !t.parentId);
    const snapshots: CoachTaskSnapshot[] = topLevelTasks.map((task) => {
      const subTaskTitles = task.subTaskIds
        .map((id) => taskById.get(id)?.title)
        .filter((title): title is string => !!title);
      const timeSpentTodayMs = task.timeSpentOnDay?.[todayDate] ?? 0;
      return {
        id: task.id,
        title: task.title,
        projectName: projectMap.get(task.projectId) ?? 'Inbox',
        isDone: !!task.isDone,
        isToday: todaySet.has(task.id) || task.dueDay === todayDate,
        timeEstimateMinutes: Math.round((task.timeEstimate || 0) / 60_000),
        timeSpentTodayMinutes: Math.round(timeSpentTodayMs / 60_000),
        totalTimeSpentMinutes: Math.round((task.timeSpent || 0) / 60_000),
        subTaskTitles,
        ...(task.notes ? { notes: task.notes } : {}),
      };
    });

    const undoneTodayCount = snapshots.filter((t) => t.isToday && !t.isDone).length;
    const completedTodayCount = snapshots.filter(
      (t) => t.isDone && (t.isToday || t.timeSpentTodayMinutes > 0),
    ).length;
    const backlogUndoneCount = snapshots.filter((t) => !t.isToday && !t.isDone).length;
    const totalTrackedTodayMinutes = snapshots.reduce(
      (sum, t) => sum + t.timeSpentTodayMinutes,
      0,
    );
    const totalEstimatedTodayMinutes = snapshots
      .filter((t) => t.isToday)
      .reduce((sum, t) => sum + t.timeEstimateMinutes, 0);

    return {
      todayDate,
      tasks: snapshots,
      undoneTodayCount,
      completedTodayCount,
      backlogUndoneCount,
      totalTrackedTodayMinutes,
      totalEstimatedTodayMinutes,
    };
  }

  async runTaskBreakdown(params: {
    readonly taskTitle: string;
    readonly notes?: string;
    readonly existingSubtasks?: readonly string[];
    readonly extraContext?: string;
    readonly signal?: AbortSignal;
    readonly onDelta?: (delta: string, fullText: string) => void;
  }): Promise<CoachStreamResult & { readonly subtasks: readonly SuggestedSubtask[] }> {
    const controller = new AbortController();
    const detachAbort = this._bindAbort(controller, params.signal);
    try {
      const result = await streamCoachTurn({
        feature: 'AI Task Breakdown',
        messages: buildTaskBreakdownMessages(params),
        temperature: 0.3,
        maxTokens: 900,
        signal: controller.signal,
        onDelta: params.onDelta,
        requireRuntime: (opts) =>
          guardNimiAction({
            feature: opts.feature ?? 'AI Task Breakdown',
            action: opts.action ?? 'ai',
            slotId: opts.slotId,
            silent: opts.silent,
          }),
      });
      const subtasks = result.ok ? parseSuggestedSubtasks(result.text) : [];
      return { ...result, subtasks };
    } finally {
      detachAbort();
    }
  }

  async runDailyTimebox(params: {
    readonly availableHours: number;
    readonly startTime: string;
    readonly focusGoal?: string;
    readonly signal?: AbortSignal;
    readonly onDelta?: (delta: string, fullText: string) => void;
  }): Promise<CoachStreamResult & { readonly plan: DailyTimeboxPlan | null }> {
    const workspace = await this.getWorkspaceSnapshot();
    const controller = new AbortController();
    const detachAbort = this._bindAbort(controller, params.signal);
    try {
      const result = await streamCoachTurn({
        feature: 'Daily Timeboxing Planner',
        messages: buildDailyTimeboxMessages({
          todayDate: workspace.todayDate,
          availableHours: params.availableHours,
          startTime: params.startTime,
          tasks: workspace.tasks,
          focusGoal: params.focusGoal,
        }),
        temperature: 0.35,
        maxTokens: 1200,
        signal: controller.signal,
        onDelta: params.onDelta,
        requireRuntime: (opts) =>
          guardNimiAction({
            feature: opts.feature ?? 'Daily Timeboxing Planner',
            action: opts.action ?? 'ai',
            slotId: opts.slotId,
            silent: opts.silent,
          }),
      });
      const knownIds = new Set(workspace.tasks.map((t) => t.id));
      const plan = result.ok ? parseDailyTimeboxPlan(result.text, knownIds) : null;
      return { ...result, plan };
    } finally {
      detachAbort();
    }
  }

  async runEveningReflection(params: {
    readonly userNote?: string;
    readonly signal?: AbortSignal;
    readonly onDelta?: (delta: string, fullText: string) => void;
  }): Promise<CoachStreamResult> {
    const workspace = await this.getWorkspaceSnapshot();
    const controller = new AbortController();
    const detachAbort = this._bindAbort(controller, params.signal);
    try {
      return await streamCoachTurn({
        feature: 'Evening Productivity Reflection',
        messages: buildEveningReflectionMessages({
          todayDate: workspace.todayDate,
          tasks: workspace.tasks,
          userNote: params.userNote,
        }),
        temperature: 0.45,
        maxTokens: 1000,
        signal: controller.signal,
        onDelta: params.onDelta,
        requireRuntime: (opts) =>
          guardNimiAction({
            feature: opts.feature ?? 'Evening Productivity Reflection',
            action: opts.action ?? 'ai',
            slotId: opts.slotId,
            silent: opts.silent,
          }),
      });
    } finally {
      detachAbort();
    }
  }

  addSubtasksToExistingTask(
    parentTaskId: string,
    subtasks: readonly SuggestedSubtask[],
  ): number {
    let added = 0;
    for (const sub of subtasks) {
      const title = sub.title.trim();
      if (!title) continue;
      this._taskService.addSubTaskTo(parentTaskId, {
        title,
        timeEstimate: Math.max(5, Math.round(sub.estimateMinutes)) * 60_000,
      });
      added += 1;
    }
    if (added > 0) {
      this._snackService.open({
        type: 'SUCCESS',
        msg: `Added ${added} AI-generated subtask${added === 1 ? '' : 's'} with time estimates.`,
        isSkipTranslate: true,
      });
    }
    return added;
  }

  createTaskWithSubtasks(
    parentTitle: string,
    subtasks: readonly SuggestedSubtask[],
  ): string {
    const today = this._dateService.todayStr();
    const parentId = this._taskService.add(
      parentTitle.trim(),
      false,
      { dueDay: today },
      false,
      true,
    );
    for (const sub of subtasks) {
      const title = sub.title.trim();
      if (!title) continue;
      this._taskService.addSubTaskTo(parentId, {
        title,
        timeEstimate: Math.max(5, Math.round(sub.estimateMinutes)) * 60_000,
      });
    }
    this._snackService.open({
      type: 'SUCCESS',
      msg: `Created task "${parentTitle.trim()}" with ${subtasks.length} subtasks in Today.`,
      isSkipTranslate: true,
    });
    return parentId;
  }

  scheduleRecommendedForToday(
    items: readonly {
      readonly taskId?: string;
      readonly title: string;
      readonly estimateMinutes: number;
    }[],
  ): number {
    const today = this._dateService.todayStr();
    let count = 0;
    for (const item of items) {
      if (item.taskId) {
        this._taskService.scheduleForTodayById(item.taskId);
        count += 1;
      } else if (item.title.trim()) {
        this._taskService.add(
          item.title.trim(),
          false,
          {
            dueDay: today,
            timeEstimate: Math.max(5, Math.round(item.estimateMinutes)) * 60_000,
          },
          false,
          true,
        );
        count += 1;
      }
    }
    if (count > 0) {
      this._snackService.open({
        type: 'SUCCESS',
        msg: `Scheduled ${count} priority item${count === 1 ? '' : 's'} into Today.`,
        isSkipTranslate: true,
      });
    }
    return count;
  }

  saveCoachNote(title: string, markdownBody: string): void {
    const content = `# ${title}\n\n${markdownBody.trim()}`;
    this._noteService.add(
      {
        content,
        isPinnedToToday: true,
      },
      true,
    );
    this._snackService.open({
      type: 'SUCCESS',
      msg: `Saved "${title}" to Today notes (Super Productivity v${environment.version}).`,
      isSkipTranslate: true,
    });
  }

  private _bindAbort(
    controller: AbortController,
    callerSignal?: AbortSignal,
  ): () => void {
    const onCallerAbort = (): void => controller.abort('user-cancelled');
    if (callerSignal) {
      if (callerSignal.aborted) {
        controller.abort('user-cancelled');
      } else {
        callerSignal.addEventListener('abort', onCallerAbort, { once: true });
      }
    }
    const unregisterSession = this._sessionService.registerAbortHandler((reason) => {
      controller.abort(reason);
    });
    return () => {
      callerSignal?.removeEventListener('abort', onCallerAbort);
      unregisterSession();
    };
  }
}
