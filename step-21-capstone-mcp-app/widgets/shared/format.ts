// Chhote formatters jo har SupplyLoop widget use karta hai.
export const money = (n: number, cur = "PKR") => `${cur} ${Math.round(n).toLocaleString("en-US")}`;
export const compact = (n: number) => new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 }).format(n);
/** UTC ISO -> Pakistan ka waqt, chhota (5 Dec, 10:00). */
export const pkTime = (iso: string | null) =>
  iso ? new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Karachi", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date(iso)) : "—";
export const pkHour = (iso: string) => {
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Karachi", hour: "2-digit", minute: "2-digit", hour12: false }).formatToParts(new Date(iso));
  const h = Number(parts.find((p) => p.type === "hour")?.value ?? 0);
  const m = Number(parts.find((p) => p.type === "minute")?.value ?? 0);
  return h + m / 60;
};
export const label = (s: string) => s.replace(/_/g, " ");
