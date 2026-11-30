import type { DatabaseSync } from "node:sqlite";
import { allProfiles, criteriaProfile, type CriteriaProfile, type Criterion } from "../catalog/builtin.js";
import {
  profileDeleteSchema, profileUpsertSchema,
  type ProfileDelete, type ProfileUpsert, type RuntimeProfile,
} from "../catalog/profiles.js";
import { transaction } from "./database.js";

export function resolveProfile(db: DatabaseSync, id: string): CriteriaProfile {
  const row = db.prepare("SELECT version, criteria FROM profiles WHERE profile_id = ?")
    .get(id) as unknown as { version: string; criteria: string } | undefined;
  if (!row) return criteriaProfile(id);
  return { id, version: row.version, criteria: JSON.parse(row.criteria) as Criterion[] };
}

export function listProfiles(db: DatabaseSync): RuntimeProfile[] {
  const builtins: RuntimeProfile[] = allProfiles().map(({ id, version, criteria }) => ({
    id, version, criteria, source: "builtin",
  }));
  const rows = db.prepare("SELECT * FROM profiles ORDER BY rowid").all() as unknown as Array<{
    profile_id: string; version: string; criteria: string;
  }>;
  const custom: RuntimeProfile[] = rows.map((row) => ({
    id: row.profile_id,
    version: row.version,
    criteria: JSON.parse(row.criteria) as Criterion[],
    source: "database",
  }));
  return [...builtins, ...custom];
}

export function upsertProfile(db: DatabaseSync, value: unknown): RuntimeProfile {
  const request = profileUpsertSchema.parse(value) as ProfileUpsert;
  if (allProfiles().some((profile) => profile.id === request.profile_id)) {
    throw new Error("Built-in profiles cannot be overwritten");
  }
  transaction(db, () => {
    db.prepare(`INSERT INTO profiles (profile_id, version, criteria, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(profile_id) DO UPDATE SET version = excluded.version,
        criteria = excluded.criteria, updated_at = excluded.updated_at`)
      .run(request.profile_id, request.version, JSON.stringify(request.criteria), new Date().toISOString());
  });
  return {
    id: request.profile_id,
    version: request.version,
    criteria: request.criteria,
    source: "database",
  };
}

export function deleteProfile(db: DatabaseSync, value: unknown) {
  const request = profileDeleteSchema.parse(value) as ProfileDelete;
  if (allProfiles().some((profile) => profile.id === request.profile_id)) {
    throw new Error("Built-in profiles cannot be deleted");
  }
  return transaction(db, () => {
    const result = db.prepare("DELETE FROM profiles WHERE profile_id = ?").run(request.profile_id);
    return { profile_id: request.profile_id, deleted: Number(result.changes) > 0 };
  });
}
