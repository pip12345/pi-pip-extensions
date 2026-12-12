import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerQuestionTool } from "./src/tool.ts";

export default function questionExtension(pi: ExtensionAPI) {
  // A question needs the terminal dialog to be answered. In print, JSON and RPC modes every call would
  // fail, so the model is offered the tool only in sessions that can show the dialog.
  pi.on("session_start", (_event, ctx) => {
    if (ctx.mode === "tui") registerQuestionTool(pi);
  });
}

export { __test } from "./src/tool.ts";
export * from "./src/format.ts";
export * from "./src/state.ts";
