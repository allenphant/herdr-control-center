import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const source = fileURLToPath(new URL("../deploy/claude-statusline-relay.sh", import.meta.url));

function setup(t) {
  const root = mkdtempSync(path.join(os.tmpdir(), "relay-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(path.join(root, "deploy"));
  const script = path.join(root, "deploy", "relay.sh");
  copyFileSync(source, script);
  const snapshot = path.join(root, "data", "claude-quota.json");
  const send = (payload) => execFileSync("bash", [script], { input: JSON.stringify(payload), encoding: "utf8" });
  const read = () => JSON.parse(readFileSync(snapshot, "utf8"));
  return { root, script, snapshot, send, read };
}

const FIVE = 1_900_000_000;
const WEEK = 1_900_400_000;
const payload = (session, five, week, fiveReset = FIVE, weekReset = WEEK) => ({
  session_id: session,
  model: { display_name: "Test" },
  rate_limits: {
    ...(five === null ? {} : { five_hour: { used_percentage: five, resets_at: fiveReset } }),
    ...(week === null ? {} : { seven_day: { used_percentage: week, resets_at: weekReset } }),
  },
});

test("a stale session cannot lower usage, drop a window or refresh the observation time", (t) => {
  const { snapshot, send, read } = setup(t);
  send(payload("active", 21, 75));
  const past = new Date(Date.now() - 600_000);
  utimesSync(snapshot, past, past);
  send(payload("idle", null, 50));
  send(payload("idle-2", 10, 60));
  assert.equal(read().rate_limits.five_hour.used_percentage, 21);
  assert.equal(read().rate_limits.seven_day.used_percentage, 75);
  assert.ok(Math.abs(statSync(snapshot).mtimeMs - past.getTime()) < 1_000);
});

test("a payload confirming the current reading refreshes the observation time", (t) => {
  const { snapshot, send } = setup(t);
  send(payload("a", 21, 75));
  const past = new Date(Date.now() - 600_000);
  utimesSync(snapshot, past, past);
  send(payload("b", null, 75));
  assert.ok(statSync(snapshot).mtimeMs > past.getTime() + 500_000);
});

test("a new window replaces the old one even with lower usage; windows merge separately", (t) => {
  const { send, read } = setup(t);
  send(payload("a", 90, 75));
  send(payload("b", 2, 40, FIVE + 18_000));
  assert.deepEqual(read().rate_limits, {
    five_hour: { used_percentage: 2, resets_at: FIVE + 18_000 },
    seven_day: { used_percentage: 75, resets_at: WEEK },
  });
});

test("payloads without rate limits leave the snapshot alone", (t) => {
  const { snapshot, send, read } = setup(t);
  send({ session_id: "fresh" });
  assert.equal(existsSync(snapshot), false);
  send(payload("a", 21, 75));
  send({ session_id: "fresh", rate_limits: {} });
  assert.equal(read().session_id, "a");
});

test("a corrupt snapshot is replaced and old leftover temp files are removed", (t) => {
  const { root, snapshot, send, read } = setup(t);
  mkdirSync(path.join(root, "data"));
  writeFileSync(snapshot, "{broken");
  const leftover = path.join(root, "data", ".claude-quota.AbC123");
  writeFileSync(leftover, "");
  utimesSync(leftover, new Date(0), new Date(0));
  send(payload("a", 21, 75));
  assert.equal(read().rate_limits.seven_day.used_percentage, 75);
  assert.equal(existsSync(leftover), false);
  assert.equal(statSync(snapshot).mode & 0o777, 0o600);
});

test("concurrent sessions always end on the highest usage", async (t) => {
  const { root, script, send, read } = setup(t);
  send(payload("seed", 1, 1));
  const run = promisify(execFile);
  await Promise.all(Array.from({ length: 24 }, (_, index) => {
    const child = run("bash", [script]);
    child.child.stdin.end(JSON.stringify(payload(`s${index}`, index + 2, index + 2)));
    return child;
  }));
  assert.equal(read().rate_limits.seven_day.used_percentage, 25);
  assert.deepEqual(readdirSync(path.join(root, "data")).sort(), ["claude-quota.json", "claude-quota.lock"]);
});
