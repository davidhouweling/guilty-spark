const TEAM_NAMES = ["Eagle", "Cobra", "Hades", "Valkyrie", "Rampart", "Cutlass", "Valor", "Hazard"];

export function getTeamName(teamId: number): string {
  return TEAM_NAMES[teamId] ?? "Unknown";
}

export function getConfiguredTeamName(teamName: string | null | undefined, teamIndex: number): string {
  return teamName == null || teamName.trim().length === 0 ? getTeamName(teamIndex) : teamName;
}
