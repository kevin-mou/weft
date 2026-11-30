import { z } from "zod";
import type { Criterion } from "../catalog/builtin.js";

export const profileUpsertSchema = z.strictObject({
  profile_id: z.string().min(1).max(100).regex(/^[A-Za-z0-9._-]+$/),
  version: z.string().min(1).max(100),
  criteria: z.array(z.strictObject({
    id: z.string().min(1).max(100),
    text: z.string().min(1).max(4000),
  })).min(1).max(50),
}).superRefine((value, context) => {
  const ids = new Set<string>();
  for (const criterion of value.criteria) {
    if (ids.has(criterion.id)) {
      context.addIssue({
        code: "custom",
        path: ["criteria"],
        message: `Duplicate criterion ID: ${criterion.id}`,
      });
    }
    ids.add(criterion.id);
  }
});

export type ProfileUpsert = z.infer<typeof profileUpsertSchema>;

export const profileDeleteSchema = z.strictObject({
  profile_id: z.string().min(1).max(100).regex(/^[A-Za-z0-9._-]+$/),
});

export type ProfileDelete = z.infer<typeof profileDeleteSchema>;

export interface RuntimeProfile {
  id: string;
  version: string;
  criteria: Criterion[];
  source: "builtin" | "database";
}
