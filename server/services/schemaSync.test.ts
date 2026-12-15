import assert from "node:assert/strict";
import test from "node:test";
import { shouldSyncDatabaseSchema } from "./schemaSync";

test("skips schema push when schema and config contents are unchanged", () => {
  assert.equal(shouldSyncDatabaseSchema({
    previousContent: Buffer.from("schema-v1"),
    nextContent: Buffer.from("schema-v1"),
    nextFileExists: true,
  }), false);
});

test("syncs when schema/config content changes, is added, is removed, or was not staged", () => {
  assert.equal(shouldSyncDatabaseSchema({ previousContent: Buffer.from("v1"), nextContent: Buffer.from("v2"), nextFileExists: true }), true);
  assert.equal(shouldSyncDatabaseSchema({ previousContent: null, nextContent: Buffer.from("v1"), nextFileExists: true }), true);
  assert.equal(shouldSyncDatabaseSchema({ previousContent: Buffer.from("v1"), nextContent: null, nextFileExists: false }), true);
  assert.equal(shouldSyncDatabaseSchema({ previousContent: Buffer.from("v1"), nextContent: null, nextFileExists: true }), true);
});

test("does not sync when an absent optional schema path was also absent before", () => {
  assert.equal(shouldSyncDatabaseSchema({ previousContent: null, nextContent: null, nextFileExists: false }), false);
});
