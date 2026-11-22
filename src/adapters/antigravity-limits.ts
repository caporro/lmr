import { z } from "zod";

const bucket = z.object({
  id: z.string().min(1),
  window: z.string().nullish(),
  remaining_fraction: z.number().min(0).max(1).nullish(),
  reset_time: z.iso.datetime({ offset: true }).nullish(),
});
const usage = z.object({
  status: z.literal("SUCCESS"),
  command: z.object({
    name: z.literal("usage"),
    data: z.object({
      groups: z.array(z.object({
        name: z.string().min(1),
        buckets: z.array(bucket),
      })),
    }),
  }),
});

const minutesByWindow = new Map([
  ["5h", 300],
  ["weekly", 10080],
]);

export function parseAccountLimits(stdout: string, runnerId: string) {
  const { groups } = usage.parse(JSON.parse(stdout)).command.data;
  const observed = new Date().toISOString();
  return {
    limits: groups.map(group => ({
      provider: "google",
      scope_id: runnerId + ":" + group.name,
      group: group.name,
      observed_at: observed,
      windows: group.buckets.map(bucket => {
        const minutes = minutesByWindow.get(bucket.window ?? "");
        return {
          id: bucket.id,
          ...(minutes !== undefined && { duration_minutes: minutes }),
          ...(bucket.remaining_fraction != null && { remaining_percent: bucket.remaining_fraction * 100 }),
          ...(bucket.reset_time != null && { resets_at: bucket.reset_time }),
        };
      }),
    })),
  };
}
