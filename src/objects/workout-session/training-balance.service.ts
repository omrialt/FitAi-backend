import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types, isValidObjectId } from 'mongoose';

import {
  ExerciseService,
  equipmentAffinity,
} from '../exercise/exercise.service';
import { MUSCLE_GROUPS } from '../exercise/exercise.schema';
import type { Exercise, MuscleGroup } from '../exercise/exercise.schema';
import { WorkoutInsightsService } from './workout-insights.service';
import type { SessionRow } from './workout-insights.service';
import { roundToIncrement } from './progression.service';

/**
 * Two questions about the shape of someone's training, rather than about one
 * lift: "which muscles am I neglecting?" and "which lifts have stopped
 * moving, and what do I do about it?".
 *
 * No model. The catalogue knows which muscles every exercise trains, and the
 * log knows what was done; both answers are arithmetic over those.
 */

export type VolumeStatus = 'low' | 'ok' | 'high';

export interface MuscleVolume {
  muscle: MuscleGroup;
  /** Working sets per week, secondary muscles counted at half. One decimal. */
  setsPerWeek: number;
  /** The range this muscle is judged against, sets per week. */
  range: { min: number; max: number };
  status: VolumeStatus;
}

export interface MuscleVolumeSummary {
  days: number;
  sessions: number;
  muscles: MuscleVolume[];
  /**
   * Sets of exercises neither the catalogue nor the session's muscle group
   * could place. Shown as a number so the map does not look complete when it
   * is not.
   */
  unmatchedSets: number;
}

export interface Plateau {
  exercise: string;
  /** Whole weeks since the best e1RM in the window was set; at least 1. */
  weeksStalled: number;
  sessions: number;
  bestSet: { weight: number; reps: number };
  bestE1rm: number;
  /** Median reps of the recent top sets — the range the user is stuck in. */
  typicalReps: number;
  options: {
    repRange: { from: number; to: number };
    /** Up to two, same equipment first. Empty when the catalogue has none. */
    variations: Pick<Exercise, 'slug' | 'nameEn' | 'nameHe' | 'equipment'>[];
    deload: {
      from: { weight: number; sets: number };
      to: { weight: number; sets: number };
      durationDays: number;
    };
  };
}

export interface PlateauSummary {
  plateaus: Plateau[];
}

const DAY_MS = 24 * 60 * 60 * 1000;
const PLATEAU_WINDOW_DAYS = 90;
/** A trend needs a run to be stuck in; below this it is "new", not stalled. */
const MIN_SESSIONS_FOR_PLATEAU = 4;
const MAX_PLATEAUS = 3;

/**
 * Weekly working sets. The 10–20 band is the common evidence-based range for
 * growth; small muscles that every compound already hits get a lower one, or
 * forearms would be "low" for everyone forever.
 */
const DEFAULT_RANGE = { min: 10, max: 20 };
const RANGES: Partial<Record<MuscleGroup, { min: number; max: number }>> = {
  forearms: { min: 4, max: 12 },
  calves: { min: 6, max: 16 },
  core: { min: 6, max: 16 },
};

/** Not muscles you can over- or under-train by sets: left off the map. */
const OFF_MAP: MuscleGroup[] = ['cardio', 'full_body'];

/**
 * Free-text muscle groups people type into plans, for exercises the
 * catalogue does not know. Exact words only, as everywhere else.
 */
const MUSCLE_ALIASES: Record<string, MuscleGroup> = {
  legs: 'quads',
  quadriceps: 'quads',
  abs: 'core',
  shoulder: 'shoulders',
  delts: 'shoulders',
  bicep: 'biceps',
  tricep: 'triceps',
  glute: 'glutes',
  calf: 'calves',
  lats: 'back',
  חזה: 'chest',
  גב: 'back',
  כתפיים: 'shoulders',
  'יד קדמית': 'biceps',
  'יד אחורית': 'triceps',
  אמות: 'forearms',
  רגליים: 'quads',
  'ארבע ראשי': 'quads',
  'ירך אחורית': 'hamstrings',
  // The app's own Hebrew label, which the session swap writes as muscleGroup.
  'מיתר הברך': 'hamstrings',
  'גוף מלא': 'full_body',
  אירובי: 'cardio',
  ישבן: 'glutes',
  תאומים: 'calves',
  בטן: 'core',
};

function muscleFromText(text: string | undefined): MuscleGroup | null {
  const key = text?.trim().toLowerCase();
  if (!key) return null;
  if ((MUSCLE_GROUPS as readonly string[]).includes(key)) {
    return key as MuscleGroup;
  }
  return MUSCLE_ALIASES[key] ?? null;
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2
    ? sorted[mid]
    : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

@Injectable()
export class TrainingBalanceService {
  constructor(
    @InjectModel('WorkoutSession')
    private readonly sessionModel: Model<unknown>,
    private readonly exercises: ExerciseService,
    private readonly insights: WorkoutInsightsService,
  ) {}

  // ─── muscle volume ────────────────────────────────────────────

  async getMuscleVolume(
    userId: string,
    days = 7,
  ): Promise<MuscleVolumeSummary> {
    const muscles = (MUSCLE_GROUPS as readonly MuscleGroup[]).filter(
      (m) => !OFF_MAP.includes(m),
    );
    const totals = new Map<MuscleGroup, number>(muscles.map((m) => [m, 0]));

    if (!isValidObjectId(userId)) {
      return this.describeVolume(days, 0, totals, 0);
    }

    const sessions = await this.read(userId, days);

    const names = [
      ...new Set(
        sessions.flatMap((s) =>
          (s.exercises ?? []).map((e) => e.name?.trim()).filter(Boolean),
        ),
      ),
    ];
    const catalogue = await this.exercises.resolveMany(names);

    let unmatchedSets = 0;
    for (const session of sessions) {
      for (const exercise of session.exercises ?? []) {
        // A set counts once whatever drops followed it: a drop set is one set
        // taken further, the same rule as `set-math.ts`.
        const sets = (exercise.sets ?? []).filter((set) => set.reps > 0).length;
        if (sets === 0) continue;

        const row = catalogue[exercise.name?.trim()];
        const primary =
          row?.primaryMuscle ?? muscleFromText(exercise.muscleGroup);
        if (!primary) {
          unmatchedSets += sets;
          continue;
        }
        if (totals.has(primary)) {
          totals.set(primary, (totals.get(primary) ?? 0) + sets);
        }
        for (const secondary of row?.secondaryMuscles ?? []) {
          if (secondary !== primary && totals.has(secondary)) {
            totals.set(secondary, (totals.get(secondary) ?? 0) + sets / 2);
          }
        }
      }
    }

    return this.describeVolume(days, sessions.length, totals, unmatchedSets);
  }

  private describeVolume(
    days: number,
    sessions: number,
    totals: Map<MuscleGroup, number>,
    unmatchedSets: number,
  ): MuscleVolumeSummary {
    const weeks = days / 7;
    const muscles: MuscleVolume[] = [...totals].map(([muscle, sets]) => {
      const range = RANGES[muscle] ?? DEFAULT_RANGE;
      const setsPerWeek = round1(sets / weeks);
      const status: VolumeStatus =
        setsPerWeek < range.min
          ? 'low'
          : setsPerWeek > range.max
            ? 'high'
            : 'ok';
      return { muscle, setsPerWeek, range, status };
    });

    return { days, sessions, muscles, unmatchedSets };
  }

  // ─── plateaus ─────────────────────────────────────────────────

  async getPlateaus(userId: string): Promise<PlateauSummary> {
    if (!isValidObjectId(userId)) return { plateaus: [] };

    const sessions = await this.read(userId, PLATEAU_WINDOW_DAYS);
    const points = this.insights.dayPoints(sessions);

    // The same verdict the history screen shows, so the two cannot disagree
    // about whether a lift is stuck.
    const stalled = this.insights
      .progressFor(points)
      .filter(
        (p) =>
          p.trend === 'stalled' &&
          p.sessions >= MIN_SESSIONS_FOR_PLATEAU &&
          p.bestSet.weight > 0,
      )
      .slice(0, MAX_PLATEAUS);

    const plateaus: Plateau[] = [];
    for (const progress of stalled) {
      const key = progress.name.toLowerCase();
      const own = points.filter((p) => p.name.toLowerCase() === key);
      const best = own.find((p) => p.estimatedOneRepMax === progress.bestE1rm);
      const last = own[own.length - 1];

      const weeksStalled = Math.max(
        1,
        Math.floor(
          (Date.now() -
            new Date(`${best?.date ?? last.date}T12:00:00Z`).getTime()) /
            (7 * DAY_MS),
        ),
      );
      const typicalReps = median(own.slice(-3).map((p) => p.reps));

      const lastSets = this.lastSetCount(sessions, key);
      const variations = await this.variationsFor(progress.name);

      plateaus.push({
        exercise: progress.name,
        weeksStalled,
        sessions: progress.sessions,
        bestSet: progress.bestSet,
        bestE1rm: progress.bestE1rm,
        typicalReps,
        options: {
          // Out of the range you are stuck in, toward the other end.
          repRange: typicalReps <= 6 ? { from: 8, to: 12 } : { from: 4, to: 6 },
          variations,
          deload: {
            from: { weight: last.weight, sets: lastSets },
            to: {
              weight: roundToIncrement(last.weight * 0.9),
              sets: Math.max(1, Math.round(lastSets * 0.6)),
            },
            durationDays: 7,
          },
        },
      });
    }

    return { plateaus };
  }

  /** Working sets of this exercise on the last day it was trained. */
  private lastSetCount(sessions: SessionRow[], key: string): number {
    for (let i = sessions.length - 1; i >= 0; i -= 1) {
      const sets = (sessions[i].exercises ?? [])
        .filter((e) => e.name?.trim().toLowerCase() === key)
        .reduce(
          (sum, e) => sum + (e.sets ?? []).filter((s) => s.reps > 0).length,
          0,
        );
      if (sets > 0) return sets;
    }
    return 1;
  }

  private async variationsFor(
    name: string,
  ): Promise<Plateau['options']['variations']> {
    const { matched, alternatives } = await this.exercises.alternativesForName(
      name,
      { limit: 20 },
    );
    if (!matched) return [];

    // Closest equipment first: a barbell bench's variation is a dumbbell
    // bench before it is a dip, the same ranking the gym profiles use.
    return [...alternatives]
      .sort(
        (a, b) =>
          equipmentAffinity(matched.equipment, b.equipment) -
          equipmentAffinity(matched.equipment, a.equipment),
      )
      .slice(0, 2)
      .map(({ slug, nameEn, nameHe, equipment }) => ({
        slug,
        nameEn,
        nameHe,
        equipment,
      }));
  }

  // ─── shared ───────────────────────────────────────────────────

  private read(userId: string, days: number): Promise<SessionRow[]> {
    return this.sessionModel
      .find({
        userId: new Types.ObjectId(userId),
        performedAt: { $gte: new Date(Date.now() - days * DAY_MS) },
      })
      .sort({ performedAt: 1 })
      .select('performedAt dayName exercises')
      .lean<SessionRow[]>()
      .exec();
  }
}
