// npm run embed: kaun si policy set kis asli company mein jaye, aur woh company kis database mein hai.
// orgId secret nahi (D1 ka organization id); yeh live test companies hain (step 7 NOTES).
import type { PolicySet } from "./policies";

export type Target = { name: string; orgId: string; database: "shared" | "enterprise"; policies: PolicySet };

export const TARGETS: Target[] = [
  { name: "NOOR UL AIN's company", orgId: "mWmNE14PxYX0YOv6PhEuXmMLsLNIcdoq", database: "shared", policies: "north" },
  { name: "sara's company", orgId: "0glCOjPywrTlTcJqEn87ukz8SyS0OZK3", database: "enterprise", policies: "south" },
];
