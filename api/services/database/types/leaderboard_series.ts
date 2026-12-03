export interface LeaderboardSeriesRow {
  GuildId: string;
  QueueNumber: number;
  QueueChannelId: string;
  ResultsChannelId: string | null;
  StartedAt: number | null;
  CompletedAt: number;
  WinnerTeamIndex: number;
  /** Null means the score is unavailable, not zero; other statistics remain valid. */
  SeriesScore: string | null;
  Source: "neatqueue";
  CreatedAt: number;
  UpdatedAt: number;
}
