// Chhote inline SVG icons (emoji har font mein ek jaise nahi dikhte, kuch mein dabba ban jate hain). currentColor se rang,
// is liye light/dark dono mein theek. aria-hidden: matlab saath likhe text se aata hai.
import type { ReactNode } from "react";

const Svg = ({ children, size = 18 }: { children: ReactNode; size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    {children}
  </svg>
);

export const Icon = {
  doc: (p: { size?: number }) => (
    <Svg {...p}>
      <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" />
      <path d="M14 3v5h5M9 13h6M9 17h4" />
    </Svg>
  ),
  ship: (p: { size?: number }) => (
    <Svg {...p}>
      <path d="M3 17l2 3h14l2-3M5 17V9h14v8M9 9V5h6v4" />
      <path d="M2 21c2 0 2-1 4-1s2 1 4 1 2-1 4-1 2 1 4 1 2-1 4-1" />
    </Svg>
  ),
  customs: (p: { size?: number }) => (
    <Svg {...p}>
      <rect x="4" y="4" width="16" height="16" rx="2" />
      <path d="M8 12l3 3 5-6" />
    </Svg>
  ),
  warning: (p: { size?: number }) => (
    <Svg {...p}>
      <path d="M12 3l9 16H3z" />
      <path d="M12 10v4M12 17h.01" />
    </Svg>
  ),
  box: (p: { size?: number }) => (
    <Svg {...p}>
      <path d="M21 8l-9-5-9 5 9 5 9-5zM3 8v8l9 5 9-5V8M12 13v8" />
    </Svg>
  ),
  cart: (p: { size?: number }) => (
    <Svg {...p}>
      <circle cx="9" cy="20" r="1.5" />
      <circle cx="18" cy="20" r="1.5" />
      <path d="M2 3h3l2.5 12h11.5l2-8H6.2" />
    </Svg>
  ),
  wrench: (p: { size?: number }) => (
    <Svg {...p}>
      <path d="M14.7 6.3a4 4 0 0 0-5.4 5.4L3 18l3 3 6.3-6.3a4 4 0 0 0 5.4-5.4l-2.6 2.6-2.4-.6-.6-2.4z" />
    </Svg>
  ),
  clock: (p: { size?: number }) => (
    <Svg {...p}>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 7v5l3 2" />
    </Svg>
  ),
  chart: (p: { size?: number }) => (
    <Svg {...p}>
      <path d="M4 20V10M10 20V4M16 20v-7M22 20H2" />
    </Svg>
  ),
  trend: (p: { size?: number }) => (
    <Svg {...p}>
      <path d="M3 17l6-6 4 4 8-8" />
      <path d="M15 7h6v6" />
    </Svg>
  ),
  hourglass: (p: { size?: number }) => (
    <Svg {...p}>
      <path d="M6 3h12M6 21h12M7 3c0 5 10 5 10 9s-10 4-10 9M17 3c0 5-10 5-10 9s10 4 10 9" />
    </Svg>
  ),
  clipboard: (p: { size?: number }) => (
    <Svg {...p}>
      <rect x="5" y="4" width="14" height="17" rx="2" />
      <path d="M9 4V3h6v1M9 11l2 2 4-4M9 17h6" />
    </Svg>
  ),
  star: (p: { size?: number }) => (
    <Svg {...p}>
      <path d="M12 3l2.7 5.6 6.1.9-4.4 4.3 1 6.1L12 17l-5.4 2.9 1-6.1L3.2 9.5l6.1-.9z" />
    </Svg>
  ),
};

/** Khaali halat: ek icon, ek line, aur kya karna hai. */
export function Empty({ icon, title, hint }: { icon: ReactNode; title: string; hint?: string }) {
  return (
    <div className="empty" role="status">
      <span className="empty-icon">{icon}</span>
      <strong>{title}</strong>
      {hint && <span className="muted small">{hint}</span>}
    </div>
  );
}

/** Data aane tak: skeleton (asal layout jaisi shakal), "loading" kehne wala text screen reader ke liye. */
export function Loading({ label, rows = 4 }: { label: string; rows?: number }) {
  return (
    <main className="sl" aria-busy="true">
      <div className="skeleton-head">
        <span className="sk sk-eyebrow" />
        <span className="sk sk-title" />
      </div>
      <div className="panel">
        {Array.from({ length: rows }, (_, i) => (
          <span key={i} className="sk sk-line" style={{ width: `${92 - i * 11}%` }} />
        ))}
      </div>
      <p className="muted small" role="status">{label}</p>
    </main>
  );
}

/** Tool ka error: saaf dabba, icon ke saath, aur kya karna hai woh error message khud batata hai. */
export function ErrorState({ message }: { message: string }) {
  return (
    <main className="sl">
      <div className="error-box" role="alert">
        <Icon.warning size={18} />
        <div>
          <strong>That didn't work</strong>
          <div className="small">{message}</div>
        </div>
      </div>
    </main>
  );
}

export type Runway = "critical" | "soon" | "ok" | "idle";

/** Forecast pill: kitne din ka stock bacha (roz ke use se). critical = vendor ke lead time se pehle khatam. */
export function RunwayPill({ days, runway, date, lead }: { days: number | null; runway: Runway; date?: string | null; lead?: number | null }) {
  if (days === null) return <span className="pill" title="No installations in the last 90 days, so no forecast.">no recent use</span>;
  const cls = runway === "critical" ? "pill bad" : runway === "soon" ? "pill warn" : "pill good";
  const title = `${days} day(s) of stock at the current rate of use${date ? `, runs out around ${date}` : ""}${runway === "critical" ? `: before a ${lead ?? 7}-day reorder could arrive` : ""}.`;
  return (
    <span className={`${cls} runway`} title={title} aria-label={title}>
      <Icon.hourglass size={11} /> {days}d
    </span>
  );
}
