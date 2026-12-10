import { applyDocumentTheme, useApp, useHostFonts, useHostStyleVariables, type App } from "@modelcontextprotocol/ext-apps/react";
import { useEffect, useState } from "react";
import type { z } from "zod";

// The one hook every widget uses. It connects to the host with the standard
// MCP Apps App class (nothing Claude- or ChatGPT-specific), follows the
// host's theme and style variables, and turns the tool result the host
// pushes in into typed data, checked against the same Zod schema the tool
// declared as its outputSchema (src/widgets/contracts.ts).

export type ToolState<T> =
  | { status: "waiting" }
  | { status: "ready"; data: T }
  | { status: "error"; message: string };

export interface ToolResultLike {
  isError?: boolean;
  content?: Array<{ type: string; text?: string }>;
  structuredContent?: unknown;
}

/** The first text block of a result, which is where our tools put their message. */
export function resultText(result: ToolResultLike): string {
  return result.content?.find((c) => c.type === "text")?.text ?? "";
}

/**
 * Checks a tool result against its schema. An error result, or data that
 * doesn't match (an older server, a broken result), becomes a readable
 * error instead of a half-drawn widget.
 */
export function parseResult<T>(schema: z.ZodType<T>, result: ToolResultLike): ToolState<T> {
  if (result.isError) return { status: "error", message: resultText(result) || "The tool reported an error." };
  const parsed = schema.safeParse(result.structuredContent);
  if (!parsed.success) return { status: "error", message: "The server sent data this widget doesn't understand. Ask the assistant to show it as text." };
  return { status: "ready", data: parsed.data };
}

export interface WidgetConnection<T, I> {
  app: App | null;
  state: ToolState<T>;
  setState: (state: ToolState<T>) => void;
  /** The arguments the model called the tool with (filters, pre-filled values). */
  input: I | null;
  connectionError: Error | null;
}

export function useToolResult<T, I = Record<string, unknown>>(name: string, schema: z.ZodType<T>): WidgetConnection<T, I> {
  const [state, setState] = useState<ToolState<T>>({ status: "waiting" });
  const [input, setInput] = useState<I | null>(null);

  const { app, error } = useApp({
    appInfo: { name, version: "1.0.0" },
    capabilities: {},
    // Handlers go on BEFORE connect(), so the first result can't be missed.
    onAppCreated: (created) => {
      created.ontoolinput = (params) => setInput((params.arguments ?? {}) as I);
      created.ontoolresult = (result) => setState(parseResult(schema, result));
      created.ontoolcancelled = () => setState({ status: "error", message: "The request was cancelled." });
      created.onhostcontextchanged = (context) => {
        if (context.theme) applyDocumentTheme(context.theme);
      };
    },
  });

  // Follow the host: light or dark, its colours and its fonts, through the
  // standard CSS variables (widgets/shared/styles.css has fallbacks).
  const context = app?.getHostContext() ?? null;
  useHostStyleVariables(app, context);
  useHostFonts(app, context);
  useEffect(() => {
    applyDocumentTheme(context?.theme ?? (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light"));
  }, [context?.theme]);

  return { app, state, setState, input, connectionError: error };
}

/** Numbers as the user's locale writes them, with two decimals for money. */
export function money(value: number, currency?: string): string {
  const n = value.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return currency ? `${currency} ${n}` : n;
}

export function count(value: number): string {
  return value.toLocaleString();
}
