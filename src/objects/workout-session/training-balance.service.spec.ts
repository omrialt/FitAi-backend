import { Test, TestingModule } from '@nestjs/testing';
import { getModelToken } from '@nestjs/mongoose';
import { Types } from 'mongoose';

import { TrainingBalanceService } from './training-balance.service';
import { WorkoutInsightsService } from './workout-insights.service';
import { ExerciseService } from '../exercise/exercise.service';

const USER = new Types.ObjectId().toHexString();
const DAY_MS = 24 * 60 * 60 * 1000;

/** Satisfies `.find().sort().select().lean().exec()`. */
function chain(result: unknown) {
  const link = {
    sort: () => link,
    select: () => link,
    lean: () => link,
    exec: () => Promise.resolve(result),
  };
  return link;
}

function daysAgo(n: number): Date {
  return new Date(Date.now() - n * DAY_MS);
}

type Set = {
  reps: number;
  weight: number;
  drops?: { reps: number; weight: number }[];
};

function session(
  at: Date,
  exercises: { name: string; muscleGroup?: string; sets: Set[] }[],
) {
  return { performedAt: at, exercises };
}

const sets = (n: number, weight = 100, reps = 8): Set[] =>
  Array.from({ length: n }, () => ({ weight, reps }));

const BENCH = {
  slug: 'barbell-bench-press',
  nameEn: 'Barbell Bench Press',
  nameHe: 'לחיצת חזה במוט',
  primaryMuscle: 'chest',
  secondaryMuscles: ['triceps', 'shoulders'],
  equipment: 'barbell',
  isCompound: true,
  aliases: [],
};

describe('TrainingBalanceService', () => {
  let service: TrainingBalanceService;
  let sessionModel: { find: jest.Mock };
  let exercises: { resolveMany: jest.Mock; alternativesForName: jest.Mock };

  beforeEach(async () => {
    sessionModel = { find: jest.fn().mockReturnValue(chain([])) };
    exercises = {
      resolveMany: jest.fn().mockResolvedValue({}),
      alternativesForName: jest
        .fn()
        .mockResolvedValue({ matched: null, alternatives: [] }),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        TrainingBalanceService,
        WorkoutInsightsService,
        { provide: getModelToken('WorkoutSession'), useValue: sessionModel },
        { provide: ExerciseService, useValue: exercises },
      ],
    }).compile();

    service = module.get(TrainingBalanceService);
  });

  describe('getMuscleVolume', () => {
    const muscle = (
      summary: Awaited<ReturnType<TrainingBalanceService['getMuscleVolume']>>,
      name: string,
    ) => summary.muscles.find((m) => m.muscle === name);

    it('counts primary muscles in full and secondary ones at half', async () => {
      sessionModel.find.mockReturnValue(
        chain([
          session(daysAgo(2), [
            { name: 'Barbell Bench Press', sets: sets(12) },
          ]),
        ]),
      );
      exercises.resolveMany.mockResolvedValue({ 'Barbell Bench Press': BENCH });

      const summary = await service.getMuscleVolume(USER, 7);

      expect(muscle(summary, 'chest')).toMatchObject({
        setsPerWeek: 12,
        status: 'ok',
      });
      expect(muscle(summary, 'triceps')).toMatchObject({
        setsPerWeek: 6,
        status: 'low',
      });
      expect(muscle(summary, 'back')).toMatchObject({
        setsPerWeek: 0,
        status: 'low',
      });
    });

    it('counts a drop set once', async () => {
      sessionModel.find.mockReturnValue(
        chain([
          session(daysAgo(1), [
            {
              name: 'Barbell Bench Press',
              sets: [
                { weight: 100, reps: 8, drops: [{ weight: 80, reps: 6 }] },
              ],
            },
          ]),
        ]),
      );
      exercises.resolveMany.mockResolvedValue({ 'Barbell Bench Press': BENCH });

      const summary = await service.getMuscleVolume(USER, 7);

      expect(muscle(summary, 'chest')?.setsPerWeek).toBe(1);
    });

    it('averages four weeks down to one', async () => {
      sessionModel.find.mockReturnValue(
        chain([
          session(daysAgo(3), [
            { name: 'Barbell Bench Press', sets: sets(40) },
          ]),
        ]),
      );
      exercises.resolveMany.mockResolvedValue({ 'Barbell Bench Press': BENCH });

      const summary = await service.getMuscleVolume(USER, 28);

      expect(muscle(summary, 'chest')?.setsPerWeek).toBe(10);
    });

    it('falls back to the session muscle group, Hebrew included, and counts what it cannot place', async () => {
      sessionModel.find.mockReturnValue(
        chain([
          session(daysAgo(1), [
            { name: 'Mystery Row', muscleGroup: 'גב', sets: sets(3) },
            { name: 'Thing', muscleGroup: 'whatever', sets: sets(2) },
          ]),
        ]),
      );

      const summary = await service.getMuscleVolume(USER, 7);

      expect(muscle(summary, 'back')?.setsPerWeek).toBe(3);
      expect(summary.unmatchedSets).toBe(2);
    });

    it('leaves cardio and full body off the map', async () => {
      const summary = await service.getMuscleVolume(USER, 7);
      const names = summary.muscles.map((m) => m.muscle);
      expect(names).not.toContain('cardio');
      expect(names).not.toContain('full_body');
    });

    it('does not query for a malformed user id', async () => {
      await service.getMuscleVolume('nope', 7);
      expect(sessionModel.find).not.toHaveBeenCalled();
    });
  });

  describe('getPlateaus', () => {
    // Climbs, then sits still for the last four sessions.
    const stuckBench = [
      session(daysAgo(40), [
        { name: 'Barbell Bench Press', sets: sets(5, 90, 5) },
      ]),
      session(daysAgo(33), [
        { name: 'Barbell Bench Press', sets: sets(5, 95, 5) },
      ]),
      session(daysAgo(26), [
        { name: 'Barbell Bench Press', sets: sets(5, 100, 5) },
      ]),
      session(daysAgo(19), [
        { name: 'Barbell Bench Press', sets: sets(5, 100, 5) },
      ]),
      session(daysAgo(12), [
        { name: 'Barbell Bench Press', sets: sets(5, 100, 4) },
      ]),
      session(daysAgo(5), [
        { name: 'Barbell Bench Press', sets: sets(5, 100, 5) },
      ]),
    ];

    it('finds a lift that stopped moving and offers three ways out', async () => {
      sessionModel.find.mockReturnValue(chain(stuckBench));
      exercises.alternativesForName.mockResolvedValue({
        matched: BENCH,
        alternatives: [
          {
            slug: 'push-up',
            nameEn: 'Push-up',
            nameHe: 'שכיבות סמיכה',
            equipment: 'bodyweight',
          },
          {
            slug: 'incline-barbell-bench-press',
            nameEn: 'Incline',
            nameHe: 'שיפוע',
            equipment: 'barbell',
          },
          {
            slug: 'dumbbell-bench-press',
            nameEn: 'DB',
            nameHe: 'משקולות',
            equipment: 'dumbbell',
          },
        ],
      });

      const { plateaus } = await service.getPlateaus(USER);

      expect(plateaus).toHaveLength(1);
      const [p] = plateaus;
      expect(p.exercise).toBe('Barbell Bench Press');
      expect(p.typicalReps).toBe(5);
      expect(p.weeksStalled).toBeGreaterThanOrEqual(3);
      expect(p.options.repRange).toEqual({ from: 8, to: 12 });
      // Same equipment first.
      expect(p.options.variations[0].slug).toBe('incline-barbell-bench-press');
      expect(p.options.variations).toHaveLength(2);
      expect(p.options.deload).toEqual({
        from: { weight: 100, sets: 5 },
        to: { weight: 90, sets: 3 },
        durationDays: 7,
      });
    });

    it('says nothing about a lift that is still climbing', async () => {
      sessionModel.find.mockReturnValue(
        chain(
          [80, 82.5, 85, 87.5, 90].map((w, i) =>
            session(daysAgo(30 - i * 6), [
              { name: 'Squat', sets: sets(3, w, 5) },
            ]),
          ),
        ),
      );

      const { plateaus } = await service.getPlateaus(USER);

      expect(plateaus).toEqual([]);
    });

    it('offers no variations when the catalogue does not know the lift', async () => {
      sessionModel.find.mockReturnValue(chain(stuckBench));

      const { plateaus } = await service.getPlateaus(USER);

      expect(plateaus[0].options.variations).toEqual([]);
    });
  });
});
