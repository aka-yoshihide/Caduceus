// Schedule tools for the model: run a prompt on an interval, optionally
// posting the result to a Discord channel. Backed by the Scheduler.
import type { App } from "../types.js";
import type { ToolRegistry } from "./registry.js";

export function registerScheduleTools(registry: ToolRegistry, app: App): void {
  registry
    .define("schedule_add", {
      description:
        "Schedule a recurring autonomous prompt. Every N seconds (minimum from scheduler.minEverySeconds, default 10) Caduceus wakes with that prompt, can use every tool, and posts the reply to channelId if given.",
      parameters: {
        type: "object",
        properties: {
          name: { type: "string", description: "Unique schedule name." },
          everySeconds: { type: "integer", minimum: 1, default: 300 },
          prompt: { type: "string" },
          channelId: { type: "string", description: "Optional channel to post the reply into." },
        },
        required: ["name", "prompt", "everySeconds"],
      },
      run: async (args) =>
        app.scheduler.add({
          name: String(args["name"]),
          everySeconds: Number(args["everySeconds"]),
          prompt: String(args["prompt"]),
          channelId: args["channelId"] != null ? String(args["channelId"]) : null,
        }),
    })
    .define("schedule_list", {
      description: "List all scheduled prompts with their interval and next run time.",
      parameters: { type: "object", properties: {} },
      run: async () => app.scheduler.list(),
    })
    .define("schedule_remove", {
      description: "Remove a scheduled prompt by name.",
      parameters: {
        type: "object",
        properties: { name: { type: "string" } },
        required: ["name"],
      },
      run: async (args) => app.scheduler.remove(String(args["name"])),
    });
}
