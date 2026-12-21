#!/usr/bin/env bun
// One read-only pass over xlikes.db into hive.jsonl. Safe to rerun: a second pass adds 0.
// DB path: $X_LIKES_DB, else the harvester's default store.
import { ingest } from "./hive";

const result = ingest();
console.log(JSON.stringify(result));
