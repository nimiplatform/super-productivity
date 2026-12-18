import {
  ChangeDetectionStrategy,
  Component,
  CUSTOM_ELEMENTS_SCHEMA,
  inject,
  OnDestroy,
  OnInit,
  signal,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { MatButton, MatIconButton } from '@angular/material/button';
import { MatCheckbox } from '@angular/material/checkbox';
import {
  MatDialogActions,
  MatDialogClose,
  MatDialogContent,
  MatDialogTitle,
} from '@angular/material/dialog';
import { MatFormField, MatLabel } from '@angular/material/form-field';
import { MatIcon } from '@angular/material/icon';
import { MatInput } from '@angular/material/input';
import { MatProgressBar } from '@angular/material/progress-bar';
import { MatOption, MatSelect } from '@angular/material/select';
import { MatTab, MatTabGroup } from '@angular/material/tabs';
import { SnackService } from '../../core/snack/snack.service';
import type {
  CoachTaskSnapshot,
  DailyTimeboxPlan,
  SuggestedSubtask,
} from '../nimi-ai-coach.core';
import { NimiAiCoachService, type CoachWorkspaceSummary } from '../nimi-ai-coach.service';

interface SelectableSubtask extends SuggestedSubtask {
  selected: boolean;
}

@Component({
  selector: 'dialog-nimi-coach',
  templateUrl: './dialog-nimi-coach.component.html',
  styleUrls: ['./dialog-nimi-coach.component.scss'],
  changeDetection: ChangeDetectionStrategy.OnPush,
  schemas: [CUSTOM_ELEMENTS_SCHEMA],
  imports: [
    FormsModule,
    MatButton,
    MatIconButton,
    MatCheckbox,
    MatDialogTitle,
    MatDialogContent,
    MatDialogActions,
    MatDialogClose,
    MatFormField,
    MatLabel,
    MatIcon,
    MatInput,
    MatProgressBar,
    MatSelect,
    MatOption,
    MatTabGroup,
    MatTab,
  ],
})
export class DialogNimiCoachComponent implements OnInit, OnDestroy {
  private readonly _coachService = inject(NimiAiCoachService);
  private readonly _snackService = inject(SnackService);

  private _activeAbort: AbortController | null = null;

  readonly workspace = signal<CoachWorkspaceSummary | null>(null);
  readonly undoneTasks = signal<readonly CoachTaskSnapshot[]>([]);
  readonly isStreaming = signal(false);
  readonly errorMessage = signal<string | null>(null);

  // Tab 1: Task Breakdown
  readonly selectedTaskId = signal<string>('__custom__');
  readonly customGoalTitle = signal<string>('');
  readonly breakdownContext = signal<string>('');
  readonly breakdownStreamPreview = signal<string>('');
  readonly suggestedSubtasks = signal<SelectableSubtask[]>([]);

  // Tab 2: Daily Timebox
  readonly availableHours = signal<number>(6);
  readonly startTime = signal<string>('09:00');
  readonly focusGoal = signal<string>('');
  readonly planStreamPreview = signal<string>('');
  readonly dailyPlan = signal<DailyTimeboxPlan | null>(null);

  // Tab 3: Evening Reflection
  readonly reflectionNote = signal<string>('');
  readonly reflectionMarkdown = signal<string>('');

  async ngOnInit(): Promise<void> {
    await this.refreshWorkspace();
  }

  ngOnDestroy(): void {
    this.stopStreaming();
  }

  async refreshWorkspace(): Promise<void> {
    const snap = await this._coachService.getWorkspaceSnapshot();
    this.workspace.set(snap);
    const undone = snap.tasks.filter((t) => !t.isDone);
    this.undoneTasks.set(undone);
    if (this.selectedTaskId() === '__custom__' && undone.length > 0) {
      const todayTask = undone.find((t) => t.isToday) ?? undone[0];
      this.selectedTaskId.set(todayTask.id);
    }
  }

  stopStreaming(): void {
    if (this._activeAbort) {
      this._activeAbort.abort();
      this._activeAbort = null;
    }
    this.isStreaming.set(false);
  }

  async generateBreakdown(): Promise<void> {
    this.errorMessage.set(null);
    const chosenId = this.selectedTaskId();
    const existingTask =
      chosenId !== '__custom__'
        ? this.undoneTasks().find((t) => t.id === chosenId)
        : undefined;
    const taskTitle = existingTask ? existingTask.title : this.customGoalTitle().trim();
    if (!taskTitle) {
      this.errorMessage.set('Choose an existing task or enter a goal title first.');
      return;
    }

    this.stopStreaming();
    const abort = new AbortController();
    this._activeAbort = abort;
    this.isStreaming.set(true);
    this.breakdownStreamPreview.set('');
    this.suggestedSubtasks.set([]);

    try {
      const result = await this._coachService.runTaskBreakdown({
        taskTitle,
        notes: existingTask?.notes,
        existingSubtasks: existingTask?.subTaskTitles,
        extraContext: this.breakdownContext(),
        signal: abort.signal,
        onDelta: (_delta, full) => {
          this.breakdownStreamPreview.set(full);
        },
      });
      if (result.connectionRequired || result.cancelled) {
        return;
      }
      if (!result.ok) {
        this.errorMessage.set(result.errorMessage ?? 'Task breakdown failed.');
        return;
      }
      this.suggestedSubtasks.set(
        result.subtasks.map((sub) => ({ ...sub, selected: true })),
      );
      if (result.subtasks.length === 0) {
        this.errorMessage.set(
          'Model returned no parseable subtasks. Review the raw output below and try again.',
        );
      }
    } finally {
      if (this._activeAbort === abort) {
        this._activeAbort = null;
        this.isStreaming.set(false);
      }
    }
  }

  toggleSubtask(index: number, checked: boolean): void {
    this.suggestedSubtasks.update((list) =>
      list.map((item, idx) => (idx === index ? { ...item, selected: checked } : item)),
    );
  }

  updateSubtaskMinutes(index: number, value: number): void {
    const minutes =
      Number.isFinite(value) && value >= 5 ? Math.min(240, Math.round(value)) : 15;
    this.suggestedSubtasks.update((list) =>
      list.map((item, idx) =>
        idx === index ? { ...item, estimateMinutes: minutes } : item,
      ),
    );
  }

  selectedSubtaskCount(): number {
    return this.suggestedSubtasks().filter((s) => s.selected).length;
  }

  async applySubtasksToStore(): Promise<void> {
    const chosen = this.suggestedSubtasks().filter((s) => s.selected);
    if (chosen.length === 0) {
      return;
    }
    const targetId = this.selectedTaskId();
    if (targetId !== '__custom__') {
      this._coachService.addSubtasksToExistingTask(targetId, chosen);
    } else {
      const title = this.customGoalTitle().trim() || 'AI Planned Task';
      this._coachService.createTaskWithSubtasks(title, chosen);
    }
    await this.refreshWorkspace();
  }

  async generateDailyPlan(): Promise<void> {
    this.errorMessage.set(null);
    this.stopStreaming();
    const abort = new AbortController();
    this._activeAbort = abort;
    this.isStreaming.set(true);
    this.planStreamPreview.set('');
    this.dailyPlan.set(null);

    try {
      const result = await this._coachService.runDailyTimebox({
        availableHours: this.availableHours(),
        startTime: this.startTime(),
        focusGoal: this.focusGoal(),
        signal: abort.signal,
        onDelta: (_delta, full) => {
          this.planStreamPreview.set(full);
        },
      });
      if (result.connectionRequired || result.cancelled) {
        return;
      }
      if (!result.ok) {
        this.errorMessage.set(result.errorMessage ?? 'Daily planning failed.');
        return;
      }
      this.dailyPlan.set(result.plan);
    } finally {
      if (this._activeAbort === abort) {
        this._activeAbort = null;
        this.isStreaming.set(false);
      }
    }
  }

  async schedulePlanTopThree(): Promise<void> {
    const plan = this.dailyPlan();
    if (!plan || plan.topThree.length === 0) {
      return;
    }
    this._coachService.scheduleRecommendedForToday(plan.topThree);
    await this.refreshWorkspace();
  }

  saveDailyPlanAsNote(): void {
    const plan = this.dailyPlan();
    if (!plan) return;
    const today = this.workspace()?.todayDate ?? 'Today';
    const lines: string[] = [];
    if (plan.topThree.length > 0) {
      lines.push('## Top 3 Priorities');
      for (const item of plan.topThree) {
        lines.push(`- **${item.title}** (${item.estimateMinutes}m) — ${item.reason}`);
      }
      lines.push('');
    }
    if (plan.schedule.length > 0) {
      lines.push('## Timeboxed Schedule');
      for (const slot of plan.schedule) {
        lines.push(
          `- **${slot.timeRange}**: ${slot.title}${slot.focusTip ? ` _(${slot.focusTip})_` : ''}`,
        );
      }
      lines.push('');
    }
    if (plan.coachNote) {
      lines.push(`> ${plan.coachNote}`);
    }
    this._coachService.saveCoachNote(`Timebox Plan (${today})`, lines.join('\n'));
  }

  async generateReflection(): Promise<void> {
    this.errorMessage.set(null);
    this.stopStreaming();
    const abort = new AbortController();
    this._activeAbort = abort;
    this.isStreaming.set(true);
    this.reflectionMarkdown.set('');

    try {
      const result = await this._coachService.runEveningReflection({
        userNote: this.reflectionNote(),
        signal: abort.signal,
        onDelta: (_delta, full) => {
          this.reflectionMarkdown.set(full);
        },
      });
      if (result.connectionRequired || result.cancelled) {
        return;
      }
      if (!result.ok) {
        this.errorMessage.set(result.errorMessage ?? 'Evening reflection failed.');
        return;
      }
      this.reflectionMarkdown.set(result.text);
    } finally {
      if (this._activeAbort === abort) {
        this._activeAbort = null;
        this.isStreaming.set(false);
      }
    }
  }

  saveReflectionAsNote(): void {
    const md = this.reflectionMarkdown().trim();
    if (!md) return;
    const today = this.workspace()?.todayDate ?? 'Today';
    this._coachService.saveCoachNote(`Evening Reflection (${today})`, md);
  }

  async copyReflection(): Promise<void> {
    const md = this.reflectionMarkdown().trim();
    if (!md) return;
    try {
      await navigator.clipboard.writeText(md);
      this._snackService.open({
        type: 'SUCCESS',
        msg: 'Copied evening reflection to clipboard.',
        isSkipTranslate: true,
      });
    } catch {
      this._snackService.open({
        type: 'ERROR',
        msg: 'Clipboard copy is unavailable in this window.',
        isSkipTranslate: true,
      });
    }
  }
}
