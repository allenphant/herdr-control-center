import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const source = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
const start = source.indexOf("async function loadQuota(");
const body = source.slice(start, source.indexOf("function quotaTargetsForAgent(", start));
const delay = source.match(/^const QUOTA_RETRY_DELAY_MS = [\d_]+;$/m)[0];

// Runs the real loadQuota against a fake network, timer and renderer.
function setup() {
  const requests = [];
  const timers = new Map();
  const renders = [];
  const toasts = [];
  let nextTimer = 0;
  const context = vm.createContext({
    ui: { refreshQuota: { disabled: false, textContent: "更新額度" } },
    appState: { quota: null },
    requestJson: (url) => new Promise((resolve, reject) => requests.push({ url, resolve, reject })),
    renderQuota: () => renders.push(context.appState.quota),
    toast: (message) => toasts.push(message),
    setTimeout: (run, ms) => { timers.set(++nextTimer, { run, ms }); return nextTimer; },
    clearTimeout: (id) => timers.delete(id),
  });
  vm.runInContext(`${delay}\nlet quotaRetryTimer;\nlet quotaRequestSequence = 0;\n${body}`, context);
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  const runTimer = async () => {
    const [[id, timer]] = timers;
    timers.delete(id);
    timer.run();
    await settle();
    return timer.ms;
  };
  return { context, requests, timers, renders, toasts, settle, runTimer };
}

const reading = (id) => ({ providers: { id } });
const fail = () => new Error("Failed to fetch");

async function loaded(t) {
  t.context.loadQuota();
  t.requests[0].resolve(reading("old"));
  await t.settle();
}

test("one failure keeps the last reading and retries after five seconds", async () => {
  const t = setup();
  await loaded(t);
  t.context.loadQuota();
  t.requests[1].reject(fail());
  await t.settle();
  assert.equal(t.context.appState.quota.providers.id, "old");
  assert.equal(t.renders.length, 2);
  assert.equal(t.context.ui.refreshQuota.disabled, false);
  assert.equal(await t.runTimer(), 5_000);
  t.requests[2].resolve(reading("new"));
  await t.settle();
  assert.equal(t.context.appState.quota.providers.id, "new");
  assert.equal(t.timers.size, 0);
});

test("a second failure shows the error and schedules nothing more", async () => {
  const t = setup();
  await loaded(t);
  t.context.loadQuota();
  t.requests[1].reject(fail());
  await t.settle();
  await t.runTimer();
  t.requests[2].reject(fail());
  await t.settle();
  assert.equal(t.context.appState.quota.error, "額度讀取失敗：Failed to fetch");
  assert.equal(t.timers.size, 0);
});

test("a failed first load stays loading until the retry fails too", async () => {
  const t = setup();
  t.context.loadQuota();
  t.requests[0].reject(fail());
  await t.settle();
  assert.equal(t.renders.length, 0);
  await t.runTimer();
  t.requests[1].reject(fail());
  await t.settle();
  assert.match(t.context.appState.quota.error, /額度讀取失敗/);
});

test("a manual refresh keeps force and the notice across the retry", async () => {
  const t = setup();
  t.context.loadQuota({ force: true, announce: true });
  t.requests[0].reject(fail());
  await t.settle();
  await t.runTimer();
  assert.equal(t.requests[1].url, "/api/quota?refresh=1");
  t.requests[1].resolve(reading("new"));
  await t.settle();
  assert.equal(t.toasts.length, 1);
});

test("a newer request cancels the retry and ignores late responses", async () => {
  const t = setup();
  t.context.loadQuota();
  t.requests[0].reject(fail());
  await t.settle();
  t.context.loadQuota();
  assert.equal(t.timers.size, 0);
  t.context.loadQuota();
  t.requests[2].resolve(reading("newest"));
  await t.settle();
  t.requests[1].reject(fail());
  await t.settle();
  assert.equal(t.context.appState.quota.providers.id, "newest");
  assert.equal(t.timers.size, 0);
});
