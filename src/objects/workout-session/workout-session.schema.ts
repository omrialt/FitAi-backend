import { z } from 'zod';
import { Schema, HydratedDocument, Model } from 'mongoose';

/**
 * A workout that actually happened.
 *
 * Until now the only record of a performed set lived at
 * `TrainingPlan.days[].exercises[].sets[].history[]` — inside the plan
 * document. That made the plan both the intent and the record, with
 * consequences that are not obvious until you hit them:
 *
 *   - a workout that deviated from the plan had nowhere to be written, which
 *     is how training actually goes;
 *   - editing or deleting a plan destroyed the history attached to it;
 *   - sharing deep-clones a plan and forks its history into two copies;
 *   - "how many workouts in the last 30 days" meant unwinding every plan
 *     document in the collection;
 *   - documents grow without bound against Mongo's 16MB ceiling.
 *
 * A session is an immutable-ish event: it references the plan it came from but
 * does not depend on it, so deleting the plan leaves the training log intact.
 * `planTitle` and `dayName` are denormalised for exactly that reason.
 */

export const sessionSourceSchema = z.enum(['app', 'migration', 'import']);

/**
 * One reduction inside a drop set: the bar comes down, the set continues.
 *
 * No `rpe` field, deliberately. A drop set carries one effort rating for the
 * whole sequence — it is performed to failure by definition, and asking for a
 * number per reduction would be asking the user to rate something they were
 * not measuring.
 */
export const performedDropSchema = z.object({
  reps: z.number().int().nonnegative(),
  weight: z.number().nonnegative(),
});

export const performedSetSchema = z.object({
  reps: z
    .number({ invalid_type_error: 'Reps must be a number' })
    .int()
    .nonnegative(),
  weight: z
    .number({ invalid_type_error: 'Weight must be a number' })
    .nonnegative(),
  /** Rate of perceived exertion, 1–10. Optional: not every logger uses it. */
  rpe: z.number().min(1).max(10).optional(),
  /**
   * Reductions performed immediately after the set above, without rest.
   *
   * `reps` and `weight` on the set itself remain the **top** portion — the
   * heaviest part, done fresh. That split is not cosmetic: it is what lets the
   * statistics stay honest. Drops are added to volume everywhere volume is
   * counted, and excluded from every strength figure — personal bests, the
   * estimated 1RM behind the strength curve, and the working weight the
   * overload coach reads.
   *
   * The reason is that a drop happens pre-fatigued, seconds after failure.
   * Eight reps at 40kg immediately after failing at 60kg is not evidence that
   * eight fresh reps at 40kg are available, and running it through Epley would
   * mint a personal best nobody actually set.
   *
   * Absent rather than empty on an ordinary set, so nothing has to distinguish
   * "no drops" from "a drop set with nothing in it".
   */
  drops: z.array(performedDropSchema).max(6).optional(),
});

/**
 * How the user felt walking in, asked before the first set. Each 1–5.
 *
 * `soreness` runs the other way from the other two (5 = very sore), because
 * that is how people answer it; `readinessScore` turns it around. Optional on
 * purpose: skipping the question is normal and is not a low score.
 */
export const readinessSchema = z.object({
  sleep: z.number().int().min(1).max(5),
  soreness: z.number().int().min(1).max(5),
  energy: z.number().int().min(1).max(5),
});

export const sessionExerciseSchema = z.object({
  name: z.string({ required_error: 'Exercise name is required' }),
  muscleGroup: z.string().optional(),
  notes: z.string().optional(),
  sets: z.array(performedSetSchema).default([]),
});

export const workoutSessionSchema = z.object({
  userId: z.union([z.string(), z.object({}).passthrough()]),
  /** Optional on purpose — an unplanned workout is still a workout. */
  planId: z
    .union([z.string(), z.object({}).passthrough()])
    .nullable()
    .optional(),
  /**
   * Idempotency key minted by the client before the first send attempt.
   *
   * This is what makes offline logging safe. A queued session can be sent,
   * time out after the server already wrote it, and be retried — without this
   * the user ends up with the same workout twice and no way to tell which is
   * real. Optional because sessions logged online predate it and do not need
   * it.
   */
  clientId: z.string().min(8).max(64).optional(),
  planTitle: z.string().optional(),
  dayName: z.string().optional(),
  performedAt: z.date(),
  durationMinutes: z.number().int().positive().optional(),
  notes: z.string().optional(),
  exercises: z.array(sessionExerciseSchema).default([]),
  readiness: readinessSchema.optional(),
  source: sessionSourceSchema.default('app'),
  createdAt: z.date().optional(),
  updatedAt: z.date().optional(),
});

export type WorkoutSession = z.infer<typeof workoutSessionSchema>;
export type SessionExercise = z.infer<typeof sessionExerciseSchema>;
export type PerformedSet = z.infer<typeof performedSetSchema>;
export type PerformedDrop = z.infer<typeof performedDropSchema>;
export type SessionSource = z.infer<typeof sessionSourceSchema>;
export type Readiness = z.infer<typeof readinessSchema>;

/** One number per check-in, 1 (wrecked) to 5 (great). */
export function readinessScore(readiness: Readiness): number {
  return (readiness.sleep + readiness.energy + (6 - readiness.soreness)) / 3;
}

const PerformedDropMongooseSchema = {
  reps: { type: Number, required: true, min: 0 },
  weight: { type: Number, required: true, min: 0 },
};

const PerformedSetMongooseSchema = {
  reps: { type: Number, required: true, min: 0 },
  weight: { type: Number, required: true, min: 0 },
  rpe: { type: Number, min: 1, max: 10 },
  // No `default: []` — an ordinary set should have no `drops` key at all
  // rather than an empty array that reads as "a drop set with no drops".
  drops: { type: [PerformedDropMongooseSchema] },
};

const SessionExerciseMongooseSchema = {
  name: { type: String, required: true },
  muscleGroup: { type: String },
  notes: { type: String },
  sets: { type: [PerformedSetMongooseSchema], default: [] },
};

const ReadinessMongooseSchema = new Schema(
  {
    sleep: { type: Number, min: 1, max: 5, required: true },
    soreness: { type: Number, min: 1, max: 5, required: true },
    energy: { type: Number, min: 1, max: 5, required: true },
  },
  { _id: false },
);

export const WorkoutSessionSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    planId: { type: Schema.Types.ObjectId, ref: 'TrainingPlan', default: null },
    // Kept alongside planId so a deleted plan does not turn the log into rows
    // of "(unknown)".
    clientId: { type: String },
    planTitle: { type: String },
    dayName: { type: String },
    performedAt: { type: Date, required: true },
    durationMinutes: { type: Number, min: 1 },
    notes: { type: String },
    exercises: { type: [SessionExerciseMongooseSchema], default: [] },
    // A single subdocument rather than three loose paths, so an old session
    // has no `readiness` at all instead of an empty object.
    readiness: { type: ReadinessMongooseSchema, required: false },
    source: {
      type: String,
      enum: ['app', 'migration', 'import'],
      default: 'app',
    },
  },
  { timestamps: true, validateBeforeSave: true },
);

// The query this collection exists to make cheap: one user's sessions in a
// date window, newest first.
WorkoutSessionSchema.index({ userId: 1, performedAt: -1 });
WorkoutSessionSchema.index({ planId: 1 });
WorkoutSessionSchema.index({ 'exercises.name': 1 });

/**
 * The constraint that makes a retried sync harmless.
 *
 * Enforced in the database rather than only in the service, because two
 * requests from the same phone can arrive concurrently on two lambdas and a
 * read-then-write check would let both through. Partial, so the sessions that
 * predate offline logging — all of which have no `clientId` — are unaffected.
 */
WorkoutSessionSchema.index(
  { userId: 1, clientId: 1 },
  {
    unique: true,
    partialFilterExpression: { clientId: { $type: 'string' } },
  },
);

/**
 * Makes the backfill re-runnable. A migrated session is uniquely identified by
 * (user, plan, day, moment); the partial filter keeps the constraint off
 * sessions logged in the app, where two genuine entries at the same second are
 * unlikely but not something to reject.
 */
WorkoutSessionSchema.index(
  { userId: 1, planId: 1, dayName: 1, performedAt: 1 },
  {
    unique: true,
    partialFilterExpression: { source: 'migration' },
  },
);

WorkoutSessionSchema.pre('save', function (next) {
  const result = workoutSessionSchema.safeParse(this.toObject());
  if (!result.success) {
    next(new Error(result.error.message));
  }
  next();
});

export type WorkoutSessionDocument = HydratedDocument<WorkoutSession>;
export type WorkoutSessionModel = Model<WorkoutSessionDocument>;
