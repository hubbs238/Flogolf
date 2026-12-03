import { cache } from "react";
import { getGolferStreaks, type GolferStreak } from "./golfer-streaks";
import { isLeagueStreakRound } from "./league-rounds";
import { createClient } from "@/lib/supabase/server";
import {
  fb18DollarsBySegment,
  cupPointsForPlayers,
  bonusMoneyOf,
  wholeDollars,
  SECOND_EIGHTEEN_RATE_SHARE,
  POINT_MULTIPLIER,
  scoreFb18,
  scoreMainGame,
  segmentsFor,
  setLengthOf,
  awardMoney,
  type Fb18Segment,
  type HoleScores,
  type RoundType,
  type PayoutTable,
  type TieDecisions,
} from "./game";
import type { MoneyBreakdown } from "./game";
import type {
  Fb18Payout,
  Golfer,
  HoleScore,
  Match,
  MatchPayout,
  MatchPlayer,
  MatchTeam,
  TieDecision,
} from "./types";

export type MatchBundle = {
  match: Match;
  /** Historical metadata included in round exports. */
  firstMajorId: string | null;
  teams: MatchTeam[];
  players: MatchPlayer[];
  payouts: PayoutTable;
  fb18Payouts: Record<Fb18Segment, PayoutTable>;
  scores: HoleScores;
  decisions: TieDecisions;
};

function toPayoutTable(rows: { position: number; units: number }[]): PayoutTable {
  const t: PayoutTable = {};
  for (const r of rows) t[r.position] = Number(r.units);
  return t;
}

function toHoleScores(rows: HoleScore[]): HoleScores {
  const s: HoleScores = {};
  for (const r of rows) {
    if (!s[r.team_id]) s[r.team_id] = {};
    s[r.team_id][r.hole] = r.strokes;
  }
  return s;
}

/** Cached across round exports in the same render. */
const getFirstMajorId = cache(async (): Promise<string | null> => {
  const supabase = await createClient();
  const { data } = await supabase
    .from("matches")
    .select("id")
    .eq("round_type", "major")
    .order("match_date", { ascending: true })
    .order("created_at", { ascending: true })
    .limit(1)
    .maybeSingle();
  return (data as { id: string } | null)?.id ?? null;
});

export async function getMatchBundle(id: string): Promise<MatchBundle | null> {
  const supabase = await createClient();

  const { data: match } = await supabase
    .from("matches").select("*").eq("id", id).maybeSingle();
  if (!match) return null;

  const firstMajorId = await getFirstMajorId();

  const [teams, players, payouts, fb18, scores, decisions] = await Promise.all([
    supabase.from("match_teams").select("*").eq("match_id", id).order("slot"),
    supabase.from("match_players").select("*").eq("match_id", id).order("slot"),
    supabase.from("match_payouts").select("*").eq("match_id", id),
    supabase.from("fb18_payouts").select("*").eq("match_id", id),
    supabase.from("hole_scores").select("*").eq("match_id", id),
    supabase.from("tie_decisions").select("*").eq("match_id", id),
  ]);

  return matchBundleFromRows(match as Match, firstMajorId, {
    teams: (teams.data ?? []) as MatchTeam[],
    players: (players.data ?? []) as MatchPlayer[],
    payouts: (payouts.data ?? []) as MatchPayout[],
    fb18: (fb18.data ?? []) as Fb18Payout[],
    scores: (scores.data ?? []) as HoleScore[],
    decisions: (decisions.data ?? []) as TieDecision[],
  });
}

export type MatchRows = {
  teams: MatchTeam[];
  players: MatchPlayer[];
  payouts: MatchPayout[];
  fb18: Fb18Payout[];
  scores: HoleScore[];
  decisions: TieDecision[];
};

export function matchBundleFromRows(match: Match, firstMajorId: string | null, rows: MatchRows): MatchBundle {
  const bySegment = (segment: Fb18Segment) =>
    toPayoutTable(rows.fb18.filter((r) => r.segment === segment));

  const decisionMap: TieDecisions = {};
  for (const d of rows.decisions) {
    decisionMap[`${d.segment}:${d.block_key}`] = d.choice;
  }

  return {
    match,
    firstMajorId,
    teams: rows.teams,
    players: rows.players,
    payouts: toPayoutTable(rows.payouts),
    fb18Payouts: {
      front: bySegment("front"),
      back: bySegment("back"),
      total: bySegment("total"),
      // Empty on every round made before this pot existed, which is how they
      // keep settling exactly as they always did.
      second: bySegment("second"),
    },
    scores: toHoleScores(rows.scores),
    decisions: decisionMap,
  };
}

/** Runs the engine over a bundle. Everything on screen comes from here. */
export function computeMatch(b: MatchBundle) {
  const teamIds = b.teams.map((t) => t.id);
  const fb18TeamIds = b.teams.filter((t) => t.in_fb18).map((t) => t.id);

  // Two independent choices: the type decides what the points are worth, the
  // set length decides how the eighteen holes are carved up.
  const roundType: RoundType = b.match.round_type === "major" ? "major" : "season";
  const setHoles = setLengthOf(b.match.set_holes);
  const multiplier = POINT_MULTIPLIER[roundType];
  const cupEligible = "gross" as const;

  const main = scoreMainGame({
    teamIds,
    scores: b.scores,
    payouts: b.payouts,
    decisions: b.decisions,
    tieDefault: b.match.tie_default,
    segments: segmentsFor(setHoles),
  });

  const rosters: Record<string, string[]> = {};
  for (const t of b.teams) {
    rosters[t.id] = b.players
      .filter((p) => p.team_id === t.id)
      .sort((a, x) => a.slot - x.slot)
      .map((p) => p.golfer_id);
  }

  const teamSizes = Object.fromEntries(teamIds.map(id => [id, rosters[id].length]));
  const fb18 = scoreFb18({
    teamIds: fb18TeamIds,
    teamSizes,
    scores: b.scores,
    payouts: b.fb18Payouts,
    frontMoneyTiers: b.match.front_money_tiers ?? undefined,
    overallMoneyOrder: b.match.overall_money_order ?? undefined,
  });

  const unitsByTeam: Record<string, number> = {};
  for (const id of teamIds) {
    unitsByTeam[id] = (main.unitsByTeam[id] ?? 0) + (fb18.unitsByTeam[id] ?? 0);
  }

  // Rates fall back down a chain: a segment override, then the side game
  // rate, then the round's main rate. Null anywhere means "inherit".
  const mainRate = wholeDollars(Number(b.match.dollars_per_unit));
  const pick = (v: number | null | undefined, fallback: number) =>
    v === null || v === undefined ? fallback : wholeDollars(Number(v));

  const fb18Rate = pick(b.match.fb18_dollars_per_unit, mainRate);
  const eighteenRate = pick(b.match.fb18_total_dollars_per_unit, fb18Rate);
  const segmentRate: Record<Fb18Segment, number> = {
    front: pick(b.match.fb18_front_dollars_per_unit, fb18Rate),
    back: pick(b.match.fb18_back_dollars_per_unit, fb18Rate),
    total: eighteenRate,
    // The second lowest eighteen falls back to a SHARE of the lowest's rate
    // rather than to the side game rate, because that is how the league pays
    // it: a half pot. A round that sets it explicitly overrides this.
    second: pick(
      b.match.fb18_second_dollars_per_unit,
      wholeDollars(eighteenRate * SECOND_EIGHTEEN_RATE_SHARE),
    ),
  };

  // Keep both eighteen-hole pots in each player’s gross winnings.
  const fb18Dollars = fb18DollarsBySegment(fb18.results, segmentRate);

  const breakdownByTeam: Record<string, MoneyBreakdown> = {};

  for (const id of teamIds) {
    const fb = fb18Dollars[id] ?? { front: 0, back: 0, total: 0, second: 0 };
    breakdownByTeam[id] = {
      main: (main.unitsByTeam[id] ?? 0) * mainRate,
      front: fb.front,
      back: fb.back,
      eighteen: fb.total + fb.second,
    };
  }

  const rakePerPlayer = wholeDollars(Number(b.match.dues_per_player ?? 0));
  const money = awardMoney({
    breakdownByTeam, rosters, rakePerPlayer, cupEligible,
  });

  // Team level winnings, rolled up here rather than in the browser so a page
  // can show the state of the round without shipping a row per player.
  const teamMoney: Record<string, { perPlayer: number; total: number }> = {};
  const dollarsPerPlayerByTeam = Object.fromEntries(teamIds.map(id => [id, 0]));
  const cupDollarsPerPlayerByTeam = { ...dollarsPerPlayerByTeam };
  for (const m of money) {
    dollarsPerPlayerByTeam[m.teamId] = m.winnings;
    cupDollarsPerPlayerByTeam[m.teamId] = m.cupDollars;
    const cur = teamMoney[m.teamId] ?? { perPlayer: m.winnings, total: 0 };
    teamMoney[m.teamId] = { perPlayer: m.winnings, total: cur.total + m.winnings };
  }

  return {
    main,
    fb18,
    unitsByTeam,
    dollarsPerPlayerByTeam,
    cupDollarsPerPlayerByTeam,
    rates: { main: mainRate, fb18: fb18Rate, segment: segmentRate },
    roundType,
    setHoles,
    multiplier,
    cupEligible,
    rakePerPlayer,
    teamMoney,
    rosters,
    teamSizes,
    money,
    points: cupPointsForPlayers(money, roundType),
  };
}

export type SeasonRow = {
  golferId: string;
  rounds: number;
  streak?: GolferStreak;
  /** The matches themselves. Earns points on every round. */
  matchMoney: number;
  /** Combined front nine, back nine, and both 18-hole cash pots. */
  bonusMoney: number;
  /** Awarded gross, including the round’s settlement rounding. */
  winnings: number;
  /** Flat charges paid to play. Money only, never points. */
  rake: number;
  /** What changed hands: match money plus bonus money, less rake. */
  dollars: number;
  /** Earned points attributed to match money. */
  pointsFromMoney: number;
  /** Earned points attributed to bonus money. */
  pointsBonus: number;
  points: number;
};

export type GolferRoundRow = {
  matchId: string;
  matchName: string;
  matchDate: string;
  course: string;
  teamName: string;
  /** A major pays double, so a row worth 270 needs to say why. */
  roundType: RoundType;
  matchMoney: number;
  bonusMoney: number;
  /** Awarded gross, including the round’s settlement rounding. */
  winnings: number;
  rake: number;
  dollars: number;
  pointsFromMoney: number;
  pointsBonus: number;
  isFivePlayerTeam: boolean;
  points: number;
};

/**
 * Every finished round, scored, with a row per player.
 *
 * Computed once and shared by the season table and the per golfer history so
 * the two cannot disagree. Rounds still in progress are excluded: a half
 * played card would put a provisional figure into someone's record.
 */
async function scoreCompletedRounds(): Promise<
  { matchId: string; matchName: string; matchDate: string; course: string;
    rows: (GolferRoundRow & { golferId: string })[] }[]
> {
  const supabase = await createClient();
  const { data: matches } = await supabase
    .from("matches")
    .select("id, name, match_date, course, round_type")
    .eq("status", "complete")
    .order("match_date", { ascending: false });

  const out = [];

  for (const m of (matches ?? []) as {
    id: string; name: string; match_date: string; course: string;
    round_type: RoundType;
  }[]) {
    const bundle = await getMatchBundle(m.id);
    if (!bundle) continue;

    const { money, points } = computeMatch(bundle);
    const teamName = new Map(bundle.teams.map((t) => [t.id, t.name]));
    const pointsByGolfer = new Map(points.map((p) => [p.golferId, p]));

    out.push({
      matchId: m.id,
      matchName: m.name,
      matchDate: m.match_date,
      course: m.course,
      rows: money.map((row) => {
        const p = pointsByGolfer.get(row.golferId);
        return {
          golferId: row.golferId,
          matchId: m.id,
          matchName: m.name,
          matchDate: m.match_date,
          course: m.course,
          teamName: teamName.get(row.teamId) ?? "",
          roundType: (m.round_type === "major" ? "major" : "season") as RoundType,
          matchMoney: row.breakdown.main,
          bonusMoney: bonusMoneyOf(row.breakdown),
          winnings: row.winnings,
          rake: row.rake,
          dollars: row.dollars,
          pointsFromMoney: p?.fromMoney ?? 0,
          pointsBonus: p?.bonus ?? 0,
          isFivePlayerTeam: p?.isFivePlayerTeam ?? false,
          points: p?.total ?? 0,
        };
      }),
    });
  }

  return out;
}

/**
 * Season standings, per player, across every finished round.
 *
 * Recomputed from hole scores rather than stored, so correcting an old
 * scorecard corrects the standings too.
 */
export async function getSeasonStandings(): Promise<SeasonRow[]> {
  const rounds = await scoreCompletedRounds();
  const streaks = getGolferStreaks(rounds.filter(round => isLeagueStreakRound(round.matchId)).map(round => ({
    date: round.matchDate,
    players: round.rows.map(row => ({ golferId: row.golferId, preRakeMoney: row.winnings })),
  })));
  const totals = new Map<string, SeasonRow>();

  for (const round of rounds) {
    for (const row of round.rows) {
      const cur = totals.get(row.golferId) ?? {
        golferId: row.golferId, rounds: 0, streak: streaks.get(row.golferId),
        matchMoney: 0, bonusMoney: 0, winnings: 0, rake: 0, dollars: 0,
        pointsFromMoney: 0, pointsBonus: 0, points: 0,
      };
      cur.rounds += 1;
      cur.matchMoney += row.matchMoney;
      cur.bonusMoney += row.bonusMoney;
      cur.winnings += row.winnings;
      cur.rake += row.rake;
      cur.dollars += row.dollars;
      cur.pointsFromMoney += row.pointsFromMoney;
      cur.pointsBonus += row.pointsBonus;
      cur.points += row.points;
      totals.set(row.golferId, cur);
    }
  }

  return [...totals.values()];
}

/**
 * What each player puts into the FLO Cup pot per round they play.
 * One place to change it if the buy in ever moves.
 */
export const CUP_BUY_IN = 10;

export type CupPot = {
  /** Player entries across every finished round, counting repeats. */
  entries: number;
  rounds: number;
  perEntry: number;
  total: number;
};

/**
 * The trophy pot: every player entry across every finished round, times the
 * buy in. Someone who played four rounds contributes four times.
 */
export async function getCupPot(): Promise<CupPot> {
  const rounds = await scoreCompletedRounds();
  const entries = rounds.reduce((n, r) => n + r.rows.length, 0);

  return {
    entries,
    rounds: rounds.length,
    perEntry: CUP_BUY_IN,
    total: entries * CUP_BUY_IN,
  };
}

/** One golfer's finished rounds, newest first. */
export async function getGolferRounds(golferId: string): Promise<GolferRoundRow[]> {
  const rounds = await scoreCompletedRounds();
  const mine: GolferRoundRow[] = [];

  for (const round of rounds) {
    const row = round.rows.find((r) => r.golferId === golferId);
    if (row) mine.push(row);
  }
  return mine;
}

/** Every golfer ever, not just the current pool, so past players still show. */
export async function getAllGolfers(): Promise<Golfer[]> {
  const supabase = await createClient();
  const { data } = await supabase.from("golfers").select("*").order("name");
  return (data ?? []) as Golfer[];
}

export async function getPoolGolfers(): Promise<Golfer[]> {
  const supabase = await createClient();
  const { data } = await supabase
    .from("golfers").select("*").eq("in_pool", true).order("name");
  return (data ?? []) as Golfer[];
}
