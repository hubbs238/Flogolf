import type { GolferStreak } from "@/lib/golfer-streaks";
import styles from "./golfer-streak.module.css";

type StreakProps = { streak?: GolferStreak | null };

const streakBadges = {
  warming: { label: "Warming up", earnings: "positive", symbol: null },
  hot: { label: "Hot", earnings: "positive", symbol: null },
  cooling: { label: "Cooling down", earnings: "negative", symbol: null },
  cold: { label: "Cold", earnings: "negative", symbol: "❄︎" },
} satisfies Record<GolferStreak["kind"], { label: string; earnings: string; symbol: string | null }>;

export function StreakBadge({ streak }: StreakProps) {
  if (!streak) return null;
  const { label, earnings, symbol } = streakBadges[streak.kind];
  const description = `${streak.weeks} consecutive weeks with ${earnings} pre-rake earnings`;
  return (
    <span className={`${styles.badge} ${styles[streak.kind]}`} title={description}>
      <span className={styles.symbol} aria-hidden="true">{symbol}</span>
      <span aria-hidden="true">{label} · <span className={styles.duration}>{streak.weeks} weeks</span></span>
      <span className="sr-only">{label} streak, {description}</span>
    </span>
  );
}

/** The artwork sits behind the content so the entire tile can carry the streak. */
export function StreakTile({ streak }: StreakProps) {
  if (!streak) return null;
  return (
    <span aria-hidden="true" className={`${styles.frame} ${styles[streak.kind]}`}>
      <span className={styles.artwork} />
      <span className={styles.atmosphere} />
    </span>
  );
}
