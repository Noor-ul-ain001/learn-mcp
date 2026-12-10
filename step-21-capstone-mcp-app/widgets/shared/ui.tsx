import type { ReactNode } from "react";
import type { ToolState } from "./use-tool-result";

// Small pieces every widget shares. All text is rendered by React as text,
// never as HTML: supplier and product names come from the database and
// could contain anything (book lesson 20.7).

export function Frame({ title, eyebrow, subtitle, aside, children }: { title: string; eyebrow?: string; subtitle?: string; aside?: ReactNode; children: ReactNode }) {
  return (
    <main className="frame">
      <header>
        <div>
          {eyebrow ? <p className="eyebrow">{eyebrow}</p> : null}
          <h1>{title}</h1>
          {subtitle ? <p className="muted">{subtitle}</p> : null}
        </div>
        {aside ?? null}
      </header>
      {children}
    </main>
  );
}

/** What to show before the result arrives, or when it is an error. Null once ready. */
export function StatusView<T>({ state, connectionError, waiting }: { state: ToolState<T>; connectionError: Error | null; waiting: string }) {
  if (connectionError) {
    return (
      <p className="notice error" role="alert">
        This widget couldn't connect to the chat app. The assistant's text answer has the same data.
      </p>
    );
  }
  if (state.status === "waiting") return <p className="notice" aria-live="polite">{waiting}</p>;
  if (state.status === "error") return <p className="notice error" role="alert">{state.message}</p>;
  return null;
}
