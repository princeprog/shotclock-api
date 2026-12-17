export const setupStepKeys = ['organization', 'league', 'season', 'divisions', 'venues', 'teams', 'schedule', 'officials'] as const;
export type SetupStepKey = (typeof setupStepKeys)[number];
export const setupActions = ['start', 'dismiss', 'resume', 'complete'] as const;
export type SetupAction = (typeof setupActions)[number];

export type SetupProgress = {
  started: boolean;
  league: boolean;
  season: boolean;
  venues: number;
  officials: number;
  divisions: { teams: number; scheduled: boolean }[];
};
export type SetupStep = { key: SetupStepKey; done: boolean; unlocked: boolean };

// A division can play once it has two teams; every such division needs its schedule.
export function setupSteps(progress: SetupProgress): SetupStep[] {
  const playable = progress.divisions.filter((division) => division.teams >= 2);
  const done: Record<SetupStepKey, boolean> = {
    organization: progress.started || progress.league,
    league: progress.league,
    season: progress.league && progress.season,
    // Every new season starts with an Open division, so this step is done unless the owner removes it.
    divisions: progress.season && progress.divisions.length > 0,
    venues: progress.league && progress.venues > 0,
    teams: progress.season && playable.length > 0,
    schedule: progress.season && playable.length > 0 && playable.every((division) => division.scheduled),
    officials: progress.league && progress.officials > 0,
  };
  const unlocked: Record<SetupStepKey, boolean> = {
    organization: true,
    league: true,
    season: done.league,
    divisions: done.season,
    venues: done.league,
    teams: done.season,
    schedule: done.teams && done.venues,
    officials: done.league,
  };
  return setupStepKeys.map((key) => ({ key, done: done[key], unlocked: unlocked[key] }));
}

export function setupComplete(steps: SetupStep[]) {
  return steps.every((step) => step.done);
}
