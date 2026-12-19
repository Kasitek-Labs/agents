import { useEffect, useId, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import {
  Activity,
  ArrowUpRight,
  CircleCheck,
  Headphones,
  Megaphone,
  MessagesSquare,
  PenLine,
  RefreshCw,
  ShieldCheck,
  Telescope,
  Wallet,
} from "lucide-react";
import { useAgentsUi } from "../context.js";
import { apiV1 } from "../api.js";
import type { AgentFixture, RunFixture } from "../types.js";
import { Badge, cx, type Tone } from "../primitives.js";

const CHART_COLORS = ["var(--chart-1)", "var(--chart-2)", "var(--chart-3)", "var(--chart-4)", "var(--chart-5)"];
const METRIC_COLORS = ["var(--green)", "var(--purple)", "var(--blue)", "var(--amber)"];
const AGENT_ICONS = [Headphones, Megaphone, PenLine, Telescope];

export interface SnapshotCardProps {
  title: string;
  value: ReactNode;
  subtitle?: ReactNode;
  onOpen?: () => void;
  children?: ReactNode;
  className?: string;
}

/** Legacy snapshot card kept for consumers that still compose it directly. */
export function SnapshotCard({ title, value, subtitle, onOpen, children, className }: SnapshotCardProps) {
  return (
    <section className={cx("snap-card", className)}>
      <header className="snap-head">
        <h2 className="snap-title">{title}</h2>
        {onOpen ? (
          <button type="button" className="snap-open" onClick={onOpen} aria-label={`Open ${title}`}>
            <ArrowUpRight size={14} />
          </button>
        ) : null}
      </header>
      <div className="snap-value">{value}</div>
      {subtitle ? <div className="snap-sub">{subtitle}</div> : null}
      {children ? <div className="snap-body">{children}</div> : null}
    </section>
  );
}

export interface DistributionSegment {
  key: string;
  label: string;
  value: number;
  detail?: string;
}

export function DistributionBar({
  segments,
  emptyLabel = "No data yet",
  ariaLabel,
}: {
  segments: DistributionSegment[];
  emptyLabel?: string;
  ariaLabel: string;
}) {
  const total = segments.reduce((sum, segment) => sum + segment.value, 0);
  const visible = segments.filter((segment) => segment.value > 0);
  if (total <= 0) {
    return <div className="dist-empty">{emptyLabel}</div>;
  }
  return (
    <div className="dist">
      <div className="dist-bar" role="img" aria-label={ariaLabel}>
        {visible.map((segment, index) => {
          const percent = (segment.value / total) * 100;
          return (
            <span
              key={segment.key}
              className="dist-seg"
              style={{ width: `${percent}%`, background: CHART_COLORS[index % CHART_COLORS.length] }}
              title={`${segment.label}: ${Math.round(percent)}%`}
            />
          );
        })}
      </div>
      <div className="dist-legend">
        {visible.map((segment, index) => {
          const percent = Math.round((segment.value / total) * 100);
          return (
            <span key={segment.key} className="dist-legend-item">
              <span
                className="dist-swatch"
                style={{ background: CHART_COLORS[index % CHART_COLORS.length] }}
                aria-hidden="true"
              />
              <span className="dist-percent">{percent}%</span>
              <span className="dist-label">{segment.label}</span>
              {segment.detail ? <span className="dist-detail">{segment.detail}</span> : null}
            </span>
          );
        })}
      </div>
    </div>
  );
}

export interface OverviewAgentView {
  id: string;
  name: string;
  model?: string | null;
  status?: AgentFixture["status"] | string;
}

export interface OverviewRunView {
  id: string;
  agentId: string;
  agentName?: string;
  title?: string;
  status: "completed" | "failed" | "pending" | "awaiting" | string;
  statusLabel?: string;
  model?: string | null;
  duration?: string | null;
  startedAt: string;
  timestamp?: number | null;
}

export interface OverviewUsageView {
  runs?: number | null;
  sessions?: number | null;
  tokens?: number | null;
  costUsd?: number | null;
}

export interface OverviewDashboardProps {
  agents: OverviewAgentView[];
  runs: OverviewRunView[];
  pendingApprovals?: number;
  usage?: OverviewUsageView | null;
  onOpenAgents?: () => void;
  onOpenActivity?: () => void;
  onOpenRun?: (runId: string) => void;
  onOpenAgent?: (agentId: string) => void;
  onOpenApprovals?: () => void;
  onRefresh?: () => void;
  refreshBusy?: boolean;
  updatedLabel?: string;
  title?: string;
  /** Optional scope line rendered above the title (used for Cloud host scope). */
  scope?: ReactNode;
}

function parseClockTime(text: string): { hours: number; minutes: number } | null {
  const match = /(\d{1,2}):(\d{2})/.exec(text);
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (!Number.isFinite(hours) || !Number.isFinite(minutes)) return null;
  return { hours, minutes };
}

/** Parses fixture labels such as "Today, 10:42" as well as ISO timestamps. */
export function parseStartedAt(value: string, now = new Date()): number | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  const iso = Date.parse(trimmed);
  if (!Number.isNaN(iso) && /\d{4}-\d{2}-\d{2}|\d{2}:\d{2}:\d{2}/.test(trimmed)) {
    return iso;
  }
  const day = new Date(now);
  day.setHours(0, 0, 0, 0);
  if (/^today/i.test(trimmed)) {
    const clock = parseClockTime(trimmed);
    if (!clock) return now.getTime();
    day.setHours(clock.hours, clock.minutes, 0, 0);
    return day.getTime();
  }
  if (/^yesterday/i.test(trimmed)) {
    const clock = parseClockTime(trimmed);
    day.setDate(day.getDate() - 1);
    if (clock) day.setHours(clock.hours, clock.minutes, 0, 0);
    return day.getTime();
  }
  const ago = /(\d+)\s*(min|minute|hr|hour|day)s?\s+ago/i.exec(trimmed);
  if (ago) {
    const amount = Number(ago[1]);
    const unit = (ago[2] ?? "").toLowerCase();
    const ms = unit.startsWith("min") ? 60_000 : unit.startsWith("h") ? 3_600_000 : 86_400_000;
    return now.getTime() - amount * ms;
  }
  const monthFirst =
    /^([A-Za-z]{3,9})\s+(\d{1,2})(?:,\s*(\d{4}))?\s*,?\s+(\d{1,2}):(\d{2})(?:\s*([AaPp][Mm]))?/.exec(
      trimmed,
    );
  const dayFirst =
    /^(\d{1,2})\s+([A-Za-z]{3,9})(?:,?\s+(\d{4}))?\s*,?\s+(\d{1,2}):(\d{2})(?:\s*([AaPp][Mm]))?/.exec(
      trimmed,
    );
  const monthNames = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
  const monthKey = monthFirst
    ? monthFirst[1]!.slice(0, 3).toLowerCase()
    : dayFirst
      ? dayFirst[2]!.slice(0, 3).toLowerCase()
      : "";
  const month = monthNames.indexOf(monthKey);
  const dayPart = monthFirst ? monthFirst[2] : dayFirst?.[1];
  const yearPart = monthFirst ? monthFirst[3] : dayFirst?.[3];
  const hourPart = monthFirst ? monthFirst[4] : dayFirst?.[4];
  const minutePart = monthFirst ? monthFirst[5] : dayFirst?.[5];
  const meridiemPart = (monthFirst ? monthFirst[6] : dayFirst?.[6])?.toLowerCase();
  if (month >= 0 && dayPart && hourPart && minutePart) {
    const day = Number(dayPart);
    const year = yearPart ? Number(yearPart) : now.getFullYear();
    let hours = Number(hourPart);
    const minutes = Number(minutePart);
    if (meridiemPart) {
      if (meridiemPart === "pm" && hours < 12) hours += 12;
      if (meridiemPart === "am" && hours === 12) hours = 0;
    }
    if (Number.isFinite(day) && Number.isFinite(hours) && Number.isFinite(minutes)) {
      const parsed = new Date(year, month, day, hours, minutes, 0, 0);
      if (!Number.isNaN(parsed.getTime())) return parsed.getTime();
    }
  }
  if (!Number.isNaN(iso)) return iso;
  return null;
}

export function formatModelLabel(model: string | null | undefined): string {
  const trimmed = (model ?? "").trim();
  if (!trimmed) return "—";
  const parts = trimmed.split("/");
  return parts.length > 1 ? parts.slice(1).join("/") : trimmed;
}

const fmt = (value: number) => value.toLocaleString("en-US");

function formatCurrency(value: number): string {
  return value.toLocaleString("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: value % 1 === 0 ? 0 : 2,
    maximumFractionDigits: 2,
  });
}

function statusMeta(run: OverviewRunView): { label: string; tone: "success" | "danger" | "warning" | "neutral" } {
  if (run.statusLabel) {
    const tone =
      run.status === "failed"
        ? "danger"
        : run.status === "pending" || run.status === "awaiting"
          ? "warning"
          : run.status === "completed"
            ? "success"
            : "neutral";
    return { label: run.statusLabel, tone };
  }
  if (run.status === "failed") return { label: "Failed", tone: "danger" };
  if (run.status === "pending" || run.status === "awaiting") return { label: "Awaiting approval", tone: "warning" };
  if (run.status === "completed") return { label: "Completed", tone: "success" };
  return { label: run.status || "Recorded", tone: "neutral" };
}

function statusColor(tone: "success" | "danger" | "warning" | "neutral"): string {
  if (tone === "danger") return "var(--danger)";
  if (tone === "warning") return "var(--amber)";
  if (tone === "neutral") return "var(--sub)";
  return "var(--green)";
}

function buildSparkSeries(runs: OverviewRunView[]): { durations: number[]; success: number[] } {
  const ordered = [...runs]
    .map((run) => ({ run, ts: run.timestamp ?? parseStartedAt(run.startedAt) }))
    .sort((a, b) => (a.ts ?? 0) - (b.ts ?? 0));
  const success: number[] = [];
  let completed = 0;
  ordered.forEach((item, index) => {
    if (item.run.status === "completed") completed += 1;
    success.push(completed / (index + 1));
  });
  const durations = ordered
    .map((item) => parseDurationMs(item.run.duration ?? ""))
    .filter((value): value is number => value !== null && value > 0);
  return { durations, success };
}

function Sparkline({ values, color, id, label }: { values: number[]; color: string; id: string; label: string }) {
  const points = useMemo(() => {
    if (values.length < 2) return [];
    const min = Math.min(...values);
    const max = Math.max(...values);
    const span = max - min || max || 1;
    return values.map((value, index) => ({
      x: (index * 100) / (values.length - 1),
      y: 36 - ((value - min) / span) * 28 - 2,
    }));
  }, [values]);

  if (points.length < 2) return null;
  const line = points.map((point, index) => `${index === 0 ? "M" : "L"}${point.x.toFixed(2)} ${point.y.toFixed(2)}`).join(" ");
  const area = `${line} L100 40 L0 40 Z`;
  return (
    <svg className="ov-spark" viewBox="0 0 100 40" preserveAspectRatio="none" role="img" aria-label={label}>
      <defs>
        <linearGradient id={id} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor={color} stopOpacity="0.2" />
          <stop offset="100%" stopColor={color} stopOpacity="0" />
        </linearGradient>
      </defs>
      <path d={area} fill={`url(#${id})`} />
      <path d={line} fill="none" stroke={color} strokeWidth="1.7" strokeLinejoin="round" strokeLinecap="round" vectorEffect="non-scaling-stroke" />
    </svg>
  );
}

function useElementWidth<T extends HTMLElement>(): [RefObject<T | null>, number] {
  const ref = useRef<T>(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    const update = () => setWidth(element.clientWidth);
    update();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(update);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return [ref, width];
}

function buildActivitySeries(runs: OverviewRunView[], days: number, now: number) {
  const buckets = days === 90 ? 30 : days;
  const spanMs = days * 86_400_000;
  const start = now - spanMs;
  const counts = new Array<number>(buckets).fill(0);
  let detailedRuns = 0;
  for (const run of runs) {
    const ts = run.timestamp ?? parseStartedAt(run.startedAt, new Date(now));
    if (ts === null) continue;
    if (ts < start - 86_400_000 || ts > now + 86_400_000) continue;
    detailedRuns += 1;
    const ratio = Math.min(0.9999, Math.max(0, (ts - start) / spanMs));
    const index = Math.min(buckets - 1, Math.max(0, Math.floor(ratio * buckets)));
    counts[index] = (counts[index] ?? 0) + 1;
  }
  const max = Math.max(1, ...counts);
  const step = max <= 4 ? 1 : Math.ceil(max / 4);
  const yMax = step * 4;
  return { buckets, counts, detailedRuns, yMax, step };
}

export function OverviewDashboard({
  agents,
  runs,
  pendingApprovals = 0,
  usage,
  onOpenAgents,
  onOpenActivity,
  onOpenRun,
  onOpenAgent,
  onOpenApprovals,
  onRefresh,
  refreshBusy = false,
  updatedLabel = "Updated just now",
  title = "Overview",
  scope,
}: OverviewDashboardProps) {
  const [days, setDays] = useState<7 | 30 | 90>(30);
  const [now] = useState(() => Date.now());
  const sparkId = useId().replace(/:/g, "");
  const [chartRef, chartWidth] = useElementWidth<HTMLDivElement>();
  const dayMs = 86_400_000;

  const agentLookup = useMemo(() => new Map(agents.map((agent) => [agent.id, agent])), [agents]);

  const runsWithTs = useMemo(
    () =>
      runs.map((run) => ({
        ...run,
        timestamp: run.timestamp ?? parseStartedAt(run.startedAt, new Date(now)),
        agentName: run.agentName ?? agentLookup.get(run.agentId)?.name ?? "Unknown agent",
        model: run.model ?? agentLookup.get(run.agentId)?.model ?? null,
      })),
    [agentLookup, now, runs],
  );

  const filteredRuns = useMemo(() => {
    const cutoff = now - days * dayMs;
    return runsWithTs
      .filter((run) => run.timestamp === null || run.timestamp >= cutoff)
      .sort((a, b) => (b.timestamp ?? 0) - (a.timestamp ?? 0));
  }, [days, now, runsWithTs]);

  const completedRuns = filteredRuns.filter((run) => run.status === "completed").length;
  const failedRuns = filteredRuns.filter((run) => run.status === "failed").length;
  const successRate = filteredRuns.length > 0 ? Math.round((completedRuns / filteredRuns.length) * 100) : null;
  const liveAgents = agents.filter((agent) => agent.status === "live" || agent.status === "live_with_changes").length;
  const draftAgents = agents.filter((agent) => agent.status === "draft").length;
  const blockedAgents = agents.filter((agent) => agent.status === "blocked").length;
  const hasCost = usage?.costUsd !== null && usage?.costUsd !== undefined && Number.isFinite(usage.costUsd);

  const sparks = useMemo(() => buildSparkSeries(filteredRuns), [filteredRuns]);
  const activity = useMemo(() => buildActivitySeries(filteredRuns, days, now), [days, filteredRuns, now]);

  const rankedAgents = useMemo(() => {
    const counts = new Map<string, number>();
    for (const run of filteredRuns) counts.set(run.agentId, (counts.get(run.agentId) ?? 0) + 1);
    return agents
      .map((agent) => ({ agent, runs: counts.get(agent.id) ?? 0 }))
      .sort((a, b) => b.runs - a.runs || a.agent.name.localeCompare(b.agent.name))
      .slice(0, 4);
  }, [agents, filteredRuns]);
  const maxAgentRuns = Math.max(1, ...rankedAgents.map((item) => item.runs));

  const w = Math.max(220, (chartWidth || 820) - 50);
  const h = 172;
  const points = activity.counts.map((count) => count / activity.yMax);
  const linePath = points
    .map((value, index) => `${index === 0 ? "M" : "L"}${((w * index) / Math.max(1, points.length - 1)).toFixed(1)} ${(h - h * value).toFixed(1)}`)
    .join(" ");
  const areaPath = `${linePath}V${h}H0Z`;
  const ticks = (chartWidth || 820) - 82 < 400 ? 4 : 6;
  const gradientRun = `${sparkId}-runs`;
  const gradientArea = `${sparkId}-area`;

  return (
    <div className="ov-page">
      <div className="ov-title-row">
        <div className="ov-title-main">
          {scope ? <div className="ov-scope">{scope}</div> : null}
          <h1 className="ov-title">{title}</h1>
        </div>
        <div className="ov-title-actions">
          <span className="ov-updated desk">{updatedLabel}</span>
          {onRefresh ? (
            <button
              type="button"
              className="ov-icon-btn"
              onClick={onRefresh}
              disabled={refreshBusy}
              aria-label="Refresh overview"
              title="Refresh"
            >
              <RefreshCw size={15} className={cx(refreshBusy && "is-spinning")} />
            </button>
          ) : null}
          <select
            className="ov-range"
            aria-label="Date range"
            value={days}
            onChange={(event) => setDays(Number(event.target.value) as 7 | 30 | 90)}
          >
            <option value={7}>Last 7 days</option>
            <option value={30}>Last 30 days</option>
            <option value={90}>Last 90 days</option>
          </select>
        </div>
      </div>

      <div className="ov-kpis">
        <article className="ov-kpi">
          <div className="ov-kpi-label">
            <Activity size={15} aria-hidden="true" />
            Agent runs
          </div>
          <div className="ov-kpi-value">{fmt(filteredRuns.length)}</div>
          <span className={cx("ov-kpi-sub", failedRuns > 0 ? "is-warn" : filteredRuns.length > 0 ? "is-good" : "is-muted")}>
            {filteredRuns.length > 0
              ? `${fmt(completedRuns)} completed${failedRuns > 0 ? ` · ${fmt(failedRuns)} failed` : ""}`
              : "No runs in this range"}
          </span>
          <Sparkline values={sparks.durations} color={METRIC_COLORS[0]!} id={gradientRun} label="Run duration trend" />
        </article>

        <article className="ov-kpi">
          <div className="ov-kpi-label">
            <MessagesSquare size={15} aria-hidden="true" />
            Agents
          </div>
          <div className="ov-kpi-value">{fmt(agents.length)}</div>
          <span className={cx("ov-kpi-sub", blockedAgents > 0 ? "is-warn" : agents.length > 0 ? "is-good" : "is-muted")}>
            {agents.length > 0
              ? `${liveAgents} live${blockedAgents > 0 ? ` · ${blockedAgents} blocked` : draftAgents > 0 ? ` · ${draftAgents} draft` : ""}`
              : "No agents yet"}
          </span>
        </article>

        <article className="ov-kpi">
          <div className="ov-kpi-label">
            <CircleCheck size={15} aria-hidden="true" />
            Success rate
          </div>
          <div className="ov-kpi-value">{successRate === null ? "—" : `${successRate}%`}</div>
          <span className={cx("ov-kpi-sub", successRate === null ? "is-muted" : failedRuns > 0 ? "is-warn" : "is-good")}>
            {filteredRuns.length > 0 ? `${completedRuns} of ${filteredRuns.length} completed` : "No runs in this range"}
          </span>
          <Sparkline values={sparks.success} color={METRIC_COLORS[2]!} id={`${sparkId}-s`} label="Success rate trend" />
        </article>

        {hasCost ? (
          <article className="ov-kpi">
            <div className="ov-kpi-label">
              <Wallet size={15} aria-hidden="true" />
              Model cost
            </div>
            <div className="ov-kpi-value">{formatCurrency(usage!.costUsd!)}</div>
            <span className="ov-kpi-sub is-muted">
              {typeof usage?.tokens === "number" ? `${fmt(usage.tokens)} tokens` : "Recorded usage"}
            </span>
          </article>
        ) : (
          <article className={cx("ov-kpi", onOpenApprovals && "is-clickable")}>
            <div className="ov-kpi-label">
              <ShieldCheck size={15} aria-hidden="true" />
              Approvals
            </div>
            <div className="ov-kpi-value">{fmt(pendingApprovals)}</div>
            <span className={cx("ov-kpi-sub", pendingApprovals > 0 ? "is-warn" : "is-muted")}>
              {pendingApprovals > 0 ? "Awaiting review" : "None pending"}
            </span>
          </article>
        )}
      </div>

      <div className="ov-middle">
        <article className="ov-card">
          <div className="ov-section ov-between">
            <h2>Activity</h2>
            <div className="ov-legend">
              <span className="ov-legend-item">
                <i className="ov-dot" style={{ color: "var(--green)" }} />
                Runs
              </span>
            </div>
          </div>
          <div className="ov-graph" ref={chartRef}>
            {filteredRuns.length === 0 ? (
              <div className="ov-graph-empty" role="status">
                <Activity size={18} aria-hidden="true" />
                <span>No runs in this range</span>
              </div>
            ) : (
              <svg role="img" aria-label={`Runs per day over the last ${days} days`} viewBox={`0 0 ${w + 50} 218`}>
                <defs>
                  <linearGradient id={gradientArea} x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0%" stopColor="var(--green)" stopOpacity="0.19" />
                    <stop offset="100%" stopColor="var(--green)" stopOpacity="0" />
                  </linearGradient>
                </defs>
                <g transform="translate(38 13)" fontSize="11" fill="var(--sub)">
                  {Array.from({ length: 5 }, (_, index) => (
                    <g key={index}>
                      <text x="-10" y={index * 43 + 4} textAnchor="end">
                        {activity.yMax - index * activity.step}
                      </text>
                      <path d={`M0 ${index * 43}h${w}`} stroke="var(--line)" strokeDasharray="3 4" fill="none" />
                    </g>
                  ))}
                  <path d={areaPath} fill={`url(#${gradientArea})`} />
                  <path
                    d={linePath}
                    fill="none"
                    stroke="var(--green)"
                    strokeWidth="1.7"
                    strokeLinejoin="round"
                    vectorEffect="non-scaling-stroke"
                  />
                  {Array.from({ length: ticks }, (_, index) => {
                    const labelDate = new Date(now - dayMs * Math.round((days - 1) * (1 - index / (ticks - 1))));
                    return (
                      <text
                        key={index}
                        x={(w * index) / (ticks - 1)}
                        y="198"
                        textAnchor={index === 0 ? "start" : index === ticks - 1 ? "end" : "middle"}
                      >
                        {labelDate.toLocaleDateString("en-US", { month: "short", day: "numeric" })}
                      </text>
                    );
                  })}
                </g>
              </svg>
            )}
          </div>
        </article>

        <article className="ov-card">
          <div className="ov-section ov-between">
            <h2>Top agents</h2>
            {onOpenAgents ? (
              <button type="button" className="ov-link" onClick={onOpenAgents}>
                All agents <ArrowUpRight size={15} aria-hidden="true" />
              </button>
            ) : null}
          </div>
          <div className="ov-agents">
            {rankedAgents.length === 0 ? (
              <div className="ov-empty-inline ov-empty-flush">No agents yet</div>
            ) : (
              rankedAgents.map(({ agent, runs: agentRuns }, index) => {
                const color = METRIC_COLORS[index % METRIC_COLORS.length]!;
                const Icon = AGENT_ICONS[index % AGENT_ICONS.length]!;
                const row = (
                  <>
                    <span className="ov-symbol" style={{ ["--c" as string]: color }}>
                      <Icon size={15} aria-hidden="true" />
                    </span>
                    <span className="ov-agent-main">
                      <span className="ov-between">
                        <span className="ov-agent-name">{agent.name}</span>
                        <span className="ov-agent-count">{fmt(agentRuns)}</span>
                      </span>
                      <span className="ov-bar">
                        <span
                          style={{
                            width: `${maxAgentRuns > 0 ? Math.round((agentRuns / maxAgentRuns) * 100) : 0}%`,
                            ["--c" as string]: color,
                          }}
                        />
                      </span>
                    </span>
                  </>
                );
                return onOpenAgent ? (
                  <button
                    key={agent.id}
                    type="button"
                    className="ov-agent"
                    onClick={() => onOpenAgent(agent.id)}
                    title={`${agent.name} · ${agentRuns} run${agentRuns === 1 ? "" : "s"}`}
                  >
                    {row}
                  </button>
                ) : (
                  <div key={agent.id} className="ov-agent" title={`${agent.name} · ${agentRuns} run${agentRuns === 1 ? "" : "s"}`}>
                    {row}
                  </div>
                );
              })
            )}
          </div>
        </article>
      </div>

      <article className="ov-card ov-recent-card">
        <div className="ov-section ov-between">
          <h2>Recent runs</h2>
          {onOpenActivity ? (
            <button type="button" className="ov-link" onClick={onOpenActivity}>
              View activity <ArrowUpRight size={15} aria-hidden="true" />
            </button>
          ) : null}
        </div>
        <div className="ov-table-scroll">
          <table className="ov-table">
            <thead>
              <tr>
                <th>Agent</th>
                <th>Status</th>
                <th>Model</th>
                <th>Duration</th>
                <th>Started</th>
              </tr>
            </thead>
            <tbody>
              {filteredRuns.length === 0 ? (
                <tr>
                  <td colSpan={5} className="ov-table-empty">
                    No runs in this range
                  </td>
                </tr>
              ) : (
                filteredRuns.slice(0, 5).map((run) => {
                  const meta = statusMeta(run);
                  const iconIndex = Math.max(0, agents.findIndex((agent) => agent.id === run.agentId));
                  const Icon = AGENT_ICONS[iconIndex % AGENT_ICONS.length]!;
                  const color = METRIC_COLORS[iconIndex % METRIC_COLORS.length]!;
                  const clickable = Boolean(onOpenRun);
                  return (
                    <tr
                      key={run.id}
                      className={cx("ov-run-tr", clickable && "is-clickable")}
                      tabIndex={clickable ? 0 : undefined}
                      onClick={clickable ? () => onOpenRun?.(run.id) : undefined}
                      onKeyDown={
                        clickable
                          ? (event) => {
                              if (event.key === "Enter" || event.key === " ") {
                                event.preventDefault();
                                onOpenRun?.(run.id);
                              }
                            }
                          : undefined
                      }
                    >
                      <td>
                        <span className="ov-agent-cell">
                          <span className="ov-symbol" style={{ ["--c" as string]: color }}>
                            <Icon size={15} aria-hidden="true" />
                          </span>
                          <span className="ov-agent-cell-copy">
                            <span className="ov-agent-cell-name">{run.agentName}</span>
                            {run.title ? <span className="ov-agent-cell-sub">{run.title}</span> : null}
                          </span>
                        </span>
                      </td>
                      <td>
                        <span className="ov-status" style={{ color: statusColor(meta.tone) }}>
                          <i className="ov-dot" />
                          {meta.label}
                        </span>
                      </td>
                      <td>{formatModelLabel(run.model)}</td>
                      <td>{run.duration && run.duration.trim() ? run.duration : "—"}</td>
                      <td>{run.startedAt}</td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </article>
    </div>
  );
}

function parseDurationMs(value: string): number | null {
  const match = /([\d.]+)\s*(ms|s|m)\b/i.exec(value);
  if (!match) return null;
  const amount = Number(match[1]);
  if (!Number.isFinite(amount)) return null;
  const unit = (match[2] ?? "s").toLowerCase();
  return unit === "m" ? amount * 60_000 : unit === "ms" ? amount : amount * 1_000;
}

function toOverviewRun(run: RunFixture, agents: AgentFixture[]): OverviewRunView {
  const agent = agents.find((item) => item.id === run.agentId);
  return {
    id: run.id,
    agentId: run.agentId,
    agentName: agent?.name ?? "Unknown agent",
    title: run.title,
    status: run.status,
    model: agent?.model ?? null,
    duration: run.duration,
    startedAt: run.startedAt,
    timestamp: parseStartedAt(run.startedAt),
  };
}

function useLiveUsage(enabled: boolean): OverviewUsageView | null {
  const [usage, setUsage] = useState<OverviewUsageView | null>(null);
  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    void apiV1<{ records?: Array<Record<string, unknown>> }>("GET", "/v1/usage-costs?limit=100")
      .then((payload) => {
        if (cancelled) return;
        const records = payload.records ?? [];
        if (records.length === 0) {
          setUsage(null);
          return;
        }
        let costUsd = 0;
        let tokens = 0;
        let hasTokens = false;
        for (const record of records) {
          const cost = record.costUsd ?? record.cost_usd;
          if (typeof cost === "number" && Number.isFinite(cost)) costUsd += cost;
          for (const field of [record.inputTokens, record.input_tokens, record.outputTokens, record.output_tokens]) {
            if (typeof field === "number" && Number.isFinite(field)) {
              tokens += field;
              hasTokens = true;
            }
          }
        }
        setUsage({ costUsd, ...(hasTokens ? { tokens } : {}) });
      })
      .catch(() => {
        if (!cancelled) setUsage(null);
      });
    return () => {
      cancelled = true;
    };
  }, [enabled]);
  return usage;
}

export function OverviewScreen() {
  const {
    agents,
    approvals,
    runs,
    navigate,
    runtimeMode,
    dataLoading,
    refresh,
  } = useAgentsUi();
  const liveUsage = useLiveUsage(runtimeMode === "live");
  const pendingApprovals = approvals.filter((approval) => approval.status === "pending").length;

  const overviewRuns = useMemo(() => runs.map((run) => toOverviewRun(run, agents)), [agents, runs]);
  const overviewAgents = useMemo<OverviewAgentView[]>(
    () => agents.map((agent) => ({ id: agent.id, name: agent.name, model: agent.model, status: agent.status })),
    [agents],
  );

  return (
    <OverviewDashboard
      agents={overviewAgents}
      runs={overviewRuns}
      pendingApprovals={pendingApprovals}
      usage={liveUsage}
      onOpenAgents={() => navigate("/agents")}
      onOpenActivity={() => navigate("/activity")}
      onOpenRun={(runId) => navigate(`/activity/${encodeURIComponent(runId)}`)}
      onOpenAgent={(agentId) => navigate(`/agents/${encodeURIComponent(agentId)}/playground`)}
      onOpenApprovals={() => navigate("/approvals")}
      onRefresh={refresh}
      refreshBusy={dataLoading}
      updatedLabel="Updated just now"
    />
  );
}

/** Small status chip used by Cloud overview server rows. */
export function OverviewStatusChip({ tone, children }: { tone: Tone; children: ReactNode }) {
  return <Badge tone={tone}>{children}</Badge>;
}

function statusToneClass(status: AgentFixture["status"]): string {
  if (status === "live") return "is-success";
  if (status === "blocked") return "is-danger";
  if (status === "paused") return "is-warning";
  if (status === "live_with_changes") return "is-info";
  return "is-warning";
}

export { statusToneClass };
