import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, FilterQuery } from 'mongoose';

import type { Exercise, MuscleGroup, Equipment } from './exercise.schema';

/**
 * Read-only access to the exercise catalogue.
 *
 * There is no create/update/delete here on purpose. The catalogue is content,
 * not user data: it ships with the app and changes when the seed changes, so
 * exposing writes would mean guarding them, and a per-user exercise would be a
 * different feature with different rules. Users who train something the
 * catalogue does not list still type it in freely — the plan's `muscleGroup`
 * field never stopped accepting free text.
 */

export interface ExerciseSearchOptions {
  search?: string;
  muscleGroup?: MuscleGroup;
  equipment?: Equipment;
  limit?: number;
}

/** What `adaptToEquipment` decided for one exercise of a workout. */
export interface AdaptedExercise {
  /** The name exactly as it was asked about. */
  name: string;
  status: 'keep' | 'swap' | 'none' | 'unknown';
  /** The catalogue row the name resolved to; absent when `unknown`. */
  exercise?: Exercise;
  /** Present only when `status` is `swap`. */
  replacement?: Exercise;
}

/**
 * How close a substitute's equipment is to the original's, 0–4. A barbell
 * bench becomes a dumbbell bench before it becomes a dip: the load, the
 * movement and the numbers in the log stay comparable. Weighted above shared
 * secondary muscles (at most a handful) and below the kind of lift (10).
 */
const LOADED: Equipment[] = [
  'barbell',
  'dumbbell',
  'kettlebell',
  'machine',
  'cable',
];
export function equipmentAffinity(from: Equipment, to: Equipment): number {
  if (from === to) return 4;
  if (from === 'barbell' && to === 'dumbbell') return 4;
  if (from === 'dumbbell' && (to === 'barbell' || to === 'kettlebell'))
    return 4;
  if (
    (from === 'machine' || from === 'cable') &&
    (to === 'machine' || to === 'cable')
  )
    return 4;
  if (LOADED.includes(from) && LOADED.includes(to)) return 3;
  if (from === 'cable' && to === 'band') return 3;
  return 0;
}

/** Enough to fill an autocomplete twice over; nobody scrolls past it. */
const DEFAULT_LIMIT = 30;
const MAX_LIMIT = 100;

/** Anything a user might type that regex would otherwise read as syntax. */
function escapeRegex(input: string): string {
  return input.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

@Injectable()
export class ExerciseService {
  constructor(
    @InjectModel('Exercise')
    private readonly exerciseModel: Model<Exercise>,
  ) {}

  /**
   * Search by name in either language, or by alias.
   *
   * Substring rather than prefix: Hebrew exercise names routinely put the
   * distinguishing word last ("לחיצת חזה בשיפוע"), so a prefix match would
   * force the user to know how the catalogue chose to phrase it.
   *
   * Compound lifts sort first because a search for "press" should surface the
   * bench press above the pec deck.
   */
  async search(options: ExerciseSearchOptions = {}): Promise<Exercise[]> {
    const filter: FilterQuery<Exercise> = {};

    const term = options.search?.trim();
    if (term) {
      const pattern = new RegExp(escapeRegex(term), 'i');
      filter.$or = [
        { nameEn: pattern },
        { nameHe: pattern },
        { aliases: pattern },
      ];
    }

    if (options.muscleGroup) {
      // Secondary muscles count: a user browsing "triceps" wants the bench
      // press in the list, even though it is filed under chest.
      filter.$and = [
        {
          $or: [
            { primaryMuscle: options.muscleGroup },
            { secondaryMuscles: options.muscleGroup },
          ],
        },
      ];
    }

    if (options.equipment) {
      filter.equipment = options.equipment;
    }

    const limit = Math.min(
      Math.max(options.limit ?? DEFAULT_LIMIT, 1),
      MAX_LIMIT,
    );

    return this.exerciseModel
      .find(filter)
      .sort({ isCompound: -1, nameEn: 1 })
      .limit(limit)
      .lean<Exercise[]>()
      .exec();
  }

  async findBySlug(slug: string): Promise<Exercise | null> {
    return this.exerciseModel.findOne({ slug }).lean<Exercise>().exec();
  }

  /**
   * Maps a free-text exercise name from a training plan onto a catalogue row.
   *
   * Plans store whatever the user typed, so this is the bridge every
   * catalogue-powered feature has to cross. It is deliberately strict: an
   * exact name in either language, then an exact alias, then nothing. No
   * fuzzy scoring and no partial matching — offering "Barbell Row" as the
   * substitute for someone's "Row Machine" because the strings overlap is
   * worse than offering nothing, because the user cannot see why it was
   * wrong.
   *
   * The caller's contract is that `null` is normal and means "hide the
   * feature for this exercise", never "show an error".
   */
  async resolveByName(name: string): Promise<Exercise | null> {
    const term = name?.trim();
    if (!term) return null;

    // Anchored and case-insensitive: an exact string, not a substring.
    const exact = new RegExp(`^${escapeRegex(term)}$`, 'i');

    return this.exerciseModel
      .findOne({
        $or: [{ nameHe: exact }, { nameEn: exact }, { aliases: exact }],
      })
      .lean<Exercise>()
      .exec();
  }

  /**
   * `resolveByName` for a list of names, in one query.
   *
   * The session screen needs it to recognise an exercise that was renamed
   * between two sessions — "Bench Press" in the plan, "לחיצת חזה" in last
   * week's log — which is the same exercise only if both strings land on the
   * same catalogue row. Same strictness as the single version: exact names
   * and exact aliases, case-insensitive, nothing fuzzy.
   *
   * Every name asked about comes back as a key, `null` when unrecognised, so
   * the caller never has to tell "not found" from "not asked".
   */
  async resolveNames(names: string[]): Promise<Record<string, string | null>> {
    const rows = await this.resolveMany(names);
    const result: Record<string, string | null> = {};
    for (const name of names) result[name] = rows[name]?.slug ?? null;
    return result;
  }

  /**
   * `resolveNames`, returning the whole catalogue row rather than its slug.
   *
   * For callers that need the muscles or the equipment of every exercise in a
   * log or a workout, without a second query per name.
   */
  async resolveMany(names: string[]): Promise<Record<string, Exercise | null>> {
    const result: Record<string, Exercise | null> = {};
    const terms = [...new Set(names.map((n) => n?.trim()).filter(Boolean))];
    for (const name of names) result[name] = null;
    if (terms.length === 0) return result;

    const patterns = terms.map((t) => new RegExp(`^${escapeRegex(t)}$`, 'i'));
    const rows = await this.exerciseModel
      .find({
        $or: [
          { nameHe: { $in: patterns } },
          { nameEn: { $in: patterns } },
          { aliases: { $in: patterns } },
        ],
      })
      .lean<Exercise[]>()
      .exec();

    const bySpelling = new Map<string, Exercise>();
    for (const row of rows) {
      for (const spelling of [row.nameHe, row.nameEn, ...(row.aliases ?? [])]) {
        if (spelling) bySpelling.set(spelling.toLowerCase(), row);
      }
    }
    for (const name of names) {
      result[name] = bySpelling.get(name?.trim().toLowerCase()) ?? null;
    }
    return result;
  }

  /**
   * A workout rewritten for the equipment at hand ("I'm at home today").
   *
   * Per exercise: kept when its equipment is available; otherwise the best
   * catalogue exercise for the same primary muscle that only needs what is
   * available — `none` when there is no such exercise, and `unknown` when the
   * catalogue does not recognise the name at all. Never fuzzy, for the reason
   * `resolveByName` gives.
   *
   * "Best" prefers the same kind of lift (a compound for a compound), then the
   * most secondary muscles in common, and avoids handing the same substitute
   * to two exercises of one workout while another candidate exists.
   *
   * One query for the names and one for every candidate, however long the
   * workout: this runs as the session screen opens.
   */
  async adaptToEquipment(
    names: string[],
    available: Equipment[],
  ): Promise<AdaptedExercise[]> {
    const allowed = new Set<Equipment>(available);
    const resolved = await this.resolveMany(names);

    const needed = new Set<MuscleGroup>();
    for (const name of names) {
      const row = resolved[name];
      if (row && !allowed.has(row.equipment)) needed.add(row.primaryMuscle);
    }

    const candidates =
      needed.size === 0
        ? []
        : await this.exerciseModel
            .find({
              primaryMuscle: { $in: [...needed] },
              equipment: { $in: [...allowed] },
            })
            .lean<Exercise[]>()
            .exec();

    const used = new Set<string>(
      names
        .map((name) => resolved[name])
        .filter((row): row is Exercise => !!row && allowed.has(row.equipment))
        .map((row) => row.slug),
    );

    return names.map((name): AdaptedExercise => {
      const row = resolved[name];
      if (!row) return { name, status: 'unknown' };
      if (allowed.has(row.equipment))
        return { name, status: 'keep', exercise: row };

      const ranked = candidates
        .filter(
          (c) => c.primaryMuscle === row.primaryMuscle && c.slug !== row.slug,
        )
        .map((c) => ({
          c,
          score:
            (c.isCompound === row.isCompound ? 10 : 0) +
            equipmentAffinity(row.equipment, c.equipment) +
            (c.secondaryMuscles ?? []).filter((m) =>
              (row.secondaryMuscles ?? []).includes(m),
            ).length +
            (used.has(c.slug) ? -100 : 0),
        }))
        .sort(
          (a, b) =>
            b.score - a.score ||
            Number(b.c.isCompound) - Number(a.c.isCompound) ||
            a.c.nameEn.localeCompare(b.c.nameEn),
        );

      const pick = ranked[0]?.c;
      if (!pick) return { name, status: 'none', exercise: row };
      used.add(pick.slug);
      return { name, status: 'swap', exercise: row, replacement: pick };
    });
  }

  /**
   * Substitutes for a free-text exercise name, in one call.
   *
   * The session screen has a name and needs alternatives; making it resolve
   * first and then ask again would be two round trips on a screen used
   * between sets, with a phone on a bench.
   */
  async alternativesForName(
    name: string,
    options: { equipment?: Equipment; limit?: number } = {},
  ): Promise<{ matched: Exercise | null; alternatives: Exercise[] }> {
    const matched = await this.resolveByName(name);
    if (!matched) return { matched: null, alternatives: [] };

    const filter: FilterQuery<Exercise> = {
      slug: { $ne: matched.slug },
      primaryMuscle: matched.primaryMuscle,
    };
    if (options.equipment) filter.equipment = options.equipment;

    const alternatives = await this.exerciseModel
      .find(filter)
      .sort({ isCompound: -1, nameEn: 1 })
      .limit(Math.min(Math.max(options.limit ?? 6, 1), MAX_LIMIT))
      .lean<Exercise[]>()
      .exec();

    return { matched, alternatives };
  }

  /**
   * Other exercises that hit the same primary muscle.
   *
   * The catalogue's whole point: with a shared vocabulary this is one query,
   * where against free-text muscle groups it was not answerable at all.
   */
  async alternatives(slug: string, limit = 6): Promise<Exercise[]> {
    const exercise = await this.findBySlug(slug);
    if (!exercise) return [];

    return this.exerciseModel
      .find({
        slug: { $ne: slug },
        primaryMuscle: exercise.primaryMuscle,
      })
      .sort({ isCompound: -1, nameEn: 1 })
      .limit(Math.min(Math.max(limit, 1), MAX_LIMIT))
      .lean<Exercise[]>()
      .exec();
  }
}
