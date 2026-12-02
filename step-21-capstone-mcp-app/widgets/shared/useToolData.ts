// Har widget ka shared hook: host se connect, host ka theme aur CSS variables, aur tool ka result.
// Sirf standard MCP Apps APIs (@modelcontextprotocol/ext-apps): koi window.openai ya Claude-only cheez nahi,
// is liye yahi widget Claude aur ChatGPT dono mein chalta hai.
import { useApp, useHostStyles, type App } from "@modelcontextprotocol/ext-apps/react";
import { useState } from "react";

type ToolResult = Parameters<NonNullable<App["ontoolresult"]>>[0];

/** Tool result ka pehla text block: errors yahin hote hain (isError: true). */
export function textOf(result: { content?: ToolResult["content"] }): string {
  const first = result.content?.find((c) => c.type === "text");
  return first && "text" in first ? first.text : "";
}

export function useToolData<Data, Args = Record<string, unknown>>(name: string) {
  const [data, setData] = useState<Data | null>(null);
  const [args, setArgs] = useState<Args | null>(null);
  const [error, setError] = useState<string | null>(null);

  const { app, error: connectError } = useApp({
    appInfo: { name, version: "0.9.0" },
    capabilities: {},
    // Handlers connect() se PEHLE lagne chahiye, warna pehla result chhoot sakta hai.
    onAppCreated: (app) => {
      // Model ne tool ko kya arguments diye (filters waghera): widget "aur dikhao" mein wahi dobara bhejta hai.
      app.ontoolinput = ({ arguments: a }) => setArgs((a ?? {}) as Args);
      app.ontoolresult = (result) => {
        if (result.isError) {
          setError(textOf(result) || "The tool returned an error.");
          return;
        }
        setError(null);
        // structuredContent tool ke outputSchema wala data hai; text sirf model aur bina-widget clients ke liye.
        setData((result.structuredContent ?? null) as Data | null);
      };
      app.ontoolcancelled = () => setError("The request was cancelled.");
    },
  });

  // Host ke colors, fonts aur light/dark theme widget par lagao (data-theme aur color-scheme bhi).
  useHostStyles(app, app?.getHostContext());

  return { app, data, setData, args, error: error ?? connectError?.message ?? null };
}

export const pkr = (n: number) =>
  new Intl.NumberFormat("en-PK", { style: "currency", currency: "PKR", maximumFractionDigits: 0 }).format(n);
