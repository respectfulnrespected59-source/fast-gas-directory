/* The gate that lets the Monday refresh publish itself. Most of these are the NEGATIVE case: it has to be able to stop. */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { check } from "../tools/publish-guard.mjs";

const FILE = fileURLToPath(new URL("../assets/data/ca.json", import.meta.url));
const real = JSON.parse(readFileSync(FILE, "utf8"));
const NOW = new Date(real.fetchedAt); // the day the shipped file was made, so the tests do not age
const copy = (edit = () => {}) => { const c = structuredClone(real); edit(c); c.count = c.listings.length; return c; };
const problems = (next, live = real) => check(live, next, NOW).problems.join(" | ");
const fake = (n) => ({ ...real.listings[0], id: "C10-9" + String(n).padStart(6, "0") + "-LIC" });

test("an ordinary week passes: a few shops open, close, move and renew", () => {
  const next = copy((c) => {
    c.listings.splice(0, 9);
    c.listings.push(...Array.from({ length: 10 }, (_, i) => fake(i)));
    for (let i = 20; i < 38; i += 1) c.listings[i].street = i + " New St";
    for (let i = 40; i < 140; i += 1) c.listings[i].expires = "2099-01-01"; // renewals are normal, however many
    for (let i = 150; i < 153; i += 1) c.listings[i].phone = "(510) 555-01" + i % 100;
  });
  assert.deepEqual(check(real, next, NOW), { problems: [], change: { added: 10, gone: 9, moved: 18, details: 3 } });
});

test("the file that is live right now passes against itself", () => assert.equal(problems(copy()), ""));

test("stops when too much changes at once", () => {
  assert.match(problems(copy((c) => c.listings.splice(0, 60))), /60 shops gone at once/);
  assert.match(problems(copy((c) => c.listings.push(...Array.from({ length: 60 }, (_, i) => fake(i))))), /60 shops added at once/);
  assert.match(problems(copy((c) => c.listings.slice(0, 100).forEach((l) => { l.name += " X"; }))), /100 shops renamed or moved/);
  for (const [field, value] of [["phone", "(900) 555-0100"], ["legalName", "Somebody Else LLC"], ["access", "med"], ["storefront", false]]) {
    assert.match(problems(copy((c) => c.listings.forEach((l) => { l[field] = value; }))), /shops with a new phone, owner or licence type at once/, field);
  }
});

test("stops on an empty, short, miscounted or missing list", () => {
  assert.match(problems(copy((c) => { c.listings = []; })), /only 0 listings/);
  assert.match(problems(copy((c) => { c.listings.length = 900; })), /only 900 listings/);
  assert.match(problems({ ...copy(), count: 5 }), /the count says 5/);
  assert.match(problems({}), /no listings/);
  assert.match(problems(copy(), { listings: [] }), /nothing|no listings/);
});

test("stops on a malformed or doubled listing", () => {
  const cases = [
    ["name", "<script>x</script>", /bad name/], ["name", " ", /bad name/], ["street", "a\nb", /bad street/], ["zip", "9461", /bad zip/],
    ["lat", 10, /bad lat/], ["phone", "call 1-900-SCAM", /bad phone/], ["id", "javascript:1", /bad id/], ["access", "free", /bad access/], ["storefront", "yes", /bad storefront/],
    ["expires", "2020-01-01", /bad expires/], ["state", "NV", /bad state/],
  ];
  for (const [field, value, want] of cases) assert.match(problems(copy((c) => { c.listings[3][field] = value; })), want, field);
  assert.match(problems(copy((c) => { c.listings[3].rating = 5; })), /not the ones the page knows/);
  assert.match(problems(copy((c) => { c.listings.push({ ...c.listings[0] }); })), /1 licence number\(s\) listed twice/);
});

test("stops when the source changed or the state's own copy is old", () => {
  assert.match(problems({ ...copy(), sourceUrl: "https://example.com/" }), /'sourceUrl' changed/);
  assert.match(problems({ ...copy(), ads: [] }), /own fields changed/);
  assert.match(problems({ ...copy(), dataRefreshedDate: "2026-01-01T00:00:00" }), /own date is off/);
  assert.match(problems({ ...copy(), dataRefreshedDate: null }), /own date is off/);
  assert.match(problems({ ...copy(), dataRefreshedDate: "soon" }), /own date is off/);
});

test("the command says no with exit 1 and cannot-run with exit 2, never 0", () => {
  const run = (...a) => spawnSync(process.execPath, [fileURLToPath(new URL("../tools/publish-guard.mjs", import.meta.url)), ...a], { encoding: "utf8" });
  assert.equal(run(FILE, "no-such-file.json").status, 2);
  assert.equal(run().status, 2);
  assert.equal(run(FILE, fileURLToPath(new URL("../tests/fixtures/not-a-list.json", import.meta.url))).status, 1);
});
