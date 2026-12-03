import { createClient } from "@/lib/supabase/server";
import { redirect } from "next/navigation";
import Link from "next/link";
import { computePlayerScore, computeAllyPoints, resolveAllyEndEpisode } from "@/lib/scoring";
import { computeLeaderboard } from "@/lib/leaderboard";
import AppShell from "@/components/app-shell";
import { buildLeagueNav } from "@/components/league-nav";
import type {
  TeamAssignment,
  EpisodeEvent,
  EliminatedCastaway,
  FinalizedEpisode,
  ChallengeSubmission,
} from "@/lib/scoring";

interface PageProps {
  params: { id: string };
}

export default async function LeaderboardPage({ params }: PageProps) {
  const supabase = createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) redirect("/");

  const leagueId = params.id;

  // Verify the user is a member of this league
  const { data: membership } = await supabase
    .from("league_members")
    .select("player_id")
    .eq("league_id", leagueId)
    .eq("player_id", user.id)
    .single();

  if (!membership) redirect("/dashboard");

  // Fetch league info
  const { data: league } = await supabase
    .from("leagues")
    .select("id, name, season_number, consolation_points, admin_id, is_complete")
    .eq("id", leagueId)
    .single();

  if (!league) redirect("/dashboard");

  const isAdmin = league.admin_id === user.id;

  // Fetch all league members with their display names
  const { data: members } = await supabase
    .from("league_members")
    .select("player_id, profiles(display_name)")
    .eq("league_id", leagueId);

  // Fetch all finalized episodes
  const { data: finalizedEpisodesRaw } = await supabase
    .from("episodes")
    .select("number, finalized_at")
    .eq("league_id", leagueId)
    .eq("is_finalized", true);

  const finalizedWithDates = (finalizedEpisodesRaw ?? []) as Array<{
    number: number;
    finalized_at: string | null;
  }>;

  const finalizedEpisodes: FinalizedEpisode[] = (finalizedEpisodesRaw ?? []).map(
    (e) => ({ number: e.number })
  );

  // Fetch all episode events for this league (join through episodes)
  const { data: episodeEventsRaw } = await supabase
    .from("episode_events")
    .select("castaway_id, points, player_id, episodes!inner(league_id, number, is_finalized)")
    .eq("episodes.league_id", leagueId)
    .eq("episodes.is_finalized", true);

  const allEpisodeEvents: EpisodeEvent[] = (episodeEventsRaw ?? []).map(
    (e: Record<string, unknown>) => ({
      episode_number: (e.episodes as Record<string, unknown>).number as number,
      castaway_id: e.castaway_id as string,
      points: e.points as number,
      player_id: (e.player_id as string | null) ?? undefined,
    })
  );

  // Fetch all eliminated castaways
  const { data: eliminatedRaw } = await supabase
    .from("castaways")
    .select("id, eliminated_episode")
    .eq("league_id", leagueId)
    .eq("is_eliminated", true);

  const eliminatedCastaways: EliminatedCastaway[] = (eliminatedRaw ?? [])
    .filter((c) => c.eliminated_episode !== null)
    .map((c) => ({
      castaway_id: c.id,
      eliminated_episode: c.eliminated_episode!,
    }));

  // Fetch all team assignments for this league
  const { data: allAssignmentsRaw } = await supabase
    .from("team_assignments")
    .select("player_id, castaway_id, points_from_episode, source")
    .eq("league_id", leagueId);

  // Fetch all correct challenge submissions for this league
  const { data: challengeSubsRaw } = await supabase
    .from("challenge_submissions")
    .select("player_id, is_correct, challenges!inner(league_id, points)")
    .eq("challenges.league_id", leagueId)
    .eq("is_correct", true);

  // Fetch non-default scoring rules to surface as a callout
  const { data: nonDefaultRulesRaw } = await supabase
    .from("scoring_rules")
    .select("id, name, points, description")
    .eq("league_id", leagueId)
    .eq("is_default", false)
    .order("created_at", { ascending: true });

  const nonDefaultRules = nonDefaultRulesRaw ?? [];

  // Fetch all castaways for name lookup
  const { data: allCastawaysRaw } = await supabase
    .from("castaways")
    .select("id, name, is_eliminated, photo_url")
    .eq("league_id", leagueId);

  const castawayMap = new Map(
    (allCastawaysRaw ?? []).map((c) => [c.id, c])
  );

  // Build player → castaway details map
  const playerCastaways = new Map<string, { name: string; is_eliminated: boolean; photo_url: string | null }[]>();
  for (const a of allAssignmentsRaw ?? []) {
    const c = castawayMap.get(a.castaway_id);
    if (!c) continue;
    const list = playerCastaways.get(a.player_id) ?? [];
    list.push({ name: c.name, is_eliminated: c.is_eliminated, photo_url: c.photo_url });
    playerCastaways.set(a.player_id, list);
  }

  // Fetch all alliances (active and ended) so points earned before an
  // alliance ended still count.
  const { data: allAlliesRaw } = await supabase
    .from("league_allies")
    .select("player_id, castaway_id, points_from_episode, ended_at")
    .eq("league_id", leagueId);

  // Build a map of castaway_id → CastawayBreakdown (across all owners)
  // so alliance points can be looked up regardless of current owner.
  // We compute each player's score and collect castaway breakdowns.
  const castawayBreakdownMap = new Map<string, import("@/lib/scoring").CastawayBreakdown>();
  for (const member of members ?? []) {
    const playerId = member.player_id;
    const assignments: TeamAssignment[] = (allAssignmentsRaw ?? [])
      .filter((a) => a.player_id === playerId)
      .map((a) => ({
        castaway_id: a.castaway_id,
        points_from_episode: a.points_from_episode,
        source: a.source as TeamAssignment["source"],
      }));
    const result = computePlayerScore(
      playerId, assignments, allEpisodeEvents, eliminatedCastaways,
      finalizedEpisodes, league.consolation_points, []
    );
    for (const cb of result.castaways) {
      castawayBreakdownMap.set(cb.castaway_id, cb);
    }
  }

  // Build alliance info: player_id → { castaway_id, castaway_name, points_from_episode, ally_pts }
  const playerAllyInfo = new Map<string, { castaway_name: string; ally_pts: number }>();
  for (const ally of allAlliesRaw ?? []) {
    const breakdown = castawayBreakdownMap.get(ally.castaway_id);
    const allyPts = breakdown
      ? computeAllyPoints(
          breakdown,
          ally.points_from_episode,
          resolveAllyEndEpisode(ally.ended_at, finalizedWithDates)
        )
      : 0;
    const castawayName = castawayMap.get(ally.castaway_id)?.name ?? "Unknown";
    const prev = playerAllyInfo.get(ally.player_id);
    playerAllyInfo.set(ally.player_id, {
      // Badge shows the current (active) ally only
      castaway_name: ally.ended_at ? (prev?.castaway_name ?? "") : castawayName,
      ally_pts: (prev?.ally_pts ?? 0) + allyPts,
    });
  }

  // Compute score for each member (direct score only; ally points added separately)
  const playerScores = (members ?? []).map((member) => {
    const playerId = member.player_id;
    const profileData = member.profiles as unknown as { display_name: string } | null;
    const displayName: string = profileData?.display_name ?? "Unknown Player";

    const assignments: TeamAssignment[] = (allAssignmentsRaw ?? [])
      .filter((a) => a.player_id === playerId)
      .map((a) => ({
        castaway_id: a.castaway_id,
        points_from_episode: a.points_from_episode,
        source: a.source as TeamAssignment["source"],
      }));

    const challengeSubs: ChallengeSubmission[] = (challengeSubsRaw ?? [])
      .filter((s: Record<string, unknown>) => s.player_id === playerId)
      .map((s: Record<string, unknown>) => ({
        points: (s.challenges as Record<string, unknown>).points as number,
        is_correct: s.is_correct as boolean,
      }));

    const scoreResult = computePlayerScore(
      playerId,
      assignments,
      allEpisodeEvents,
      eliminatedCastaways,
      finalizedEpisodes,
      league.consolation_points,
      challengeSubs
    );

    const allyPts = playerAllyInfo.get(playerId)?.ally_pts ?? 0;

    return {
      player_id: playerId,
      display_name: displayName,
      total: scoreResult.total + allyPts,
    };
  });

  const leaderboard = computeLeaderboard(playerScores);

  return (
    <AppShell
      title={`${league.name} — Leaderboard`}
      backHref="/dashboard"
      backLabel="Dashboard"
      navLinks={await buildLeagueNav(supabase, leagueId, isAdmin)}
    >
      <div className="p-4 sm:p-6 max-w-5xl mx-auto space-y-4">
        {league.is_complete && (
          <Link
            href={`/league/${leagueId}/recap`}
            className="block rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm font-medium text-amber-900 hover:bg-amber-100 transition-colors"
          >
            🏆 The season is over. See the season recap
          </Link>
        )}
        <p className="text-sm text-muted-foreground">
          Season {league.season_number} &middot;{" "}
          {finalizedEpisodes.length} episode
          {finalizedEpisodes.length !== 1 ? "s" : ""} scored
        </p>

        {!league.is_complete && nonDefaultRules.length > 0 && (
          <details className="rounded-lg border border-blue-200 bg-blue-50 px-4 py-3">
            <summary className="text-sm font-semibold text-blue-900 cursor-pointer select-none list-none flex items-center justify-between">
              <span>⭐ Bonus Rules for Next Episode ({nonDefaultRules.length})</span>
              <span className="text-blue-500 text-xs">tap to expand</span>
            </summary>
            <ul className="space-y-1 mt-2">
              {nonDefaultRules.map((rule) => (
                <li key={rule.id} className="flex items-start justify-between gap-4 text-sm text-blue-800">
                  <span className="flex-1">
                    <span className="font-medium">{rule.name}</span>
                    {rule.description && (
                      <span className="text-blue-700 font-normal"> — {rule.description}</span>
                    )}
                  </span>
                  <span className={`tabular-nums font-semibold shrink-0 ${rule.points < 0 ? "text-red-700" : "text-blue-900"}`}>
                    {rule.points > 0 ? `+${rule.points}` : rule.points}
                  </span>
                </li>
              ))}
            </ul>
          </details>
        )}

        {leaderboard.length === 0 ? (
          <div className="rounded-lg border border-dashed border-border p-10 text-center">
            <p className="text-muted-foreground text-sm">
              No players in this league yet.
            </p>
          </div>
        ) : (
          <div className="rounded-lg border border-border overflow-hidden">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-border bg-muted/50">
                  <th className="px-3 sm:px-4 py-3 text-left font-medium text-muted-foreground w-12">
                    Rank
                  </th>
                  <th className="px-3 sm:px-4 py-3 text-left font-medium text-muted-foreground">
                    Player
                  </th>
                  <th className="hidden lg:table-cell px-3 sm:px-4 py-3 text-left font-medium text-muted-foreground">
                    Castaways
                  </th>
                  <th className="px-3 sm:px-4 py-3 text-right font-medium text-muted-foreground w-24">
                    Points
                  </th>
                </tr>
              </thead>
              <tbody>
                {leaderboard.map((entry) => {
                  const isCurrentUser = entry.player_id === user.id;
                  const castawayList = playerCastaways.get(entry.player_id) ?? [];
                  return (
                    <tr
                      key={entry.player_id}
                      className={`border-b border-border last:border-0 transition-colors hover:bg-muted/30 ${
                        isCurrentUser ? "bg-primary/5" : ""
                      }`}
                    >
                      <td className="px-3 sm:px-4 py-3 tabular-nums font-semibold text-muted-foreground">
                        {entry.rank}
                      </td>
                      <td className="px-3 sm:px-4 py-3">
                        <Link
                          href={`/league/${leagueId}/team/${entry.player_id}`}
                          className="font-medium hover:underline min-h-[44px] flex flex-col justify-center"
                        >
                          <span>
                            {entry.display_name}
                            {isCurrentUser && (
                              <span className="ml-2 text-xs text-muted-foreground font-normal">
                                (you)
                              </span>
                            )}
                          </span>
                          {/* Show castaways inline on small screens only */}
                          {castawayList.length > 0 && (
                            <span className="flex flex-wrap gap-2 mt-1 lg:hidden">
                              {castawayList.map((c) => (
                                <span
                                  key={c.name}
                                  className={`inline-flex items-center gap-1 text-xs text-muted-foreground font-normal ${
                                    c.is_eliminated ? "opacity-50" : ""
                                  }`}
                                >
                                  {c.photo_url ? (
                                    /* eslint-disable-next-line @next/next/no-img-element */
                                    <img
                                      src={c.photo_url}
                                      alt={c.name}
                                      className="rounded-full object-cover w-5 h-5 shrink-0"
                                    />
                                  ) : (
                                    <span className="w-5 h-5 rounded-full bg-muted shrink-0" />
                                  )}
                                  <span className={c.is_eliminated ? "line-through" : ""}>
                                    {c.name}
                                  </span>
                                </span>
                              ))}
                            </span>
                          )}
                          {/* Alliance indicator on small screens */}
                          {!!playerAllyInfo.get(entry.player_id)?.castaway_name && (
                            <span className="mt-1 lg:hidden inline-flex items-center gap-1 text-xs text-amber-700 font-normal">
                              🤝 Allied: {playerAllyInfo.get(entry.player_id)!.castaway_name}
                            </span>
                          )}
                        </Link>
                      </td>
                      <td className="hidden lg:table-cell px-3 sm:px-4 py-3">
                        {castawayList.length > 0 && (
                          <div className="flex flex-wrap gap-2">
                            {castawayList.map((c) => (
                              <span
                                key={c.name}
                                className={`inline-flex items-center gap-1 text-xs text-muted-foreground ${
                                  c.is_eliminated ? "opacity-50" : ""
                                }`}
                              >
                                {c.photo_url ? (
                                  /* eslint-disable-next-line @next/next/no-img-element */
                                  <img
                                    src={c.photo_url}
                                    alt={c.name}
                                    className="rounded-full object-cover w-5 h-5 shrink-0"
                                  />
                                ) : (
                                  <span className="w-5 h-5 rounded-full bg-muted shrink-0" />
                                )}
                                <span className={c.is_eliminated ? "line-through" : ""}>
                                  {c.name}
                                </span>
                              </span>
                            ))}
                          </div>
                        )}
                        {/* Alliance indicator on desktop */}
                        {!!playerAllyInfo.get(entry.player_id)?.castaway_name && (
                          <span className="inline-flex items-center gap-1 text-xs text-amber-700 bg-amber-50 border border-amber-200 rounded-full px-2 py-0.5">
                            🤝 Allied: {playerAllyInfo.get(entry.player_id)!.castaway_name}
                          </span>
                        )}
                      </td>
                      <td className="px-3 sm:px-4 py-3 text-right tabular-nums font-semibold">
                        {entry.total}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </AppShell>
  );
}
