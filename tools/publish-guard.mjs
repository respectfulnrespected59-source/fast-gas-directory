/**
 * The last gate before the Monday refresh publishes ITSELF.
 *
 *   node tools/publish-guard.mjs <live ca.json> <new ca.json>
 *
 * tools/audit-ca.mjs proves every listing matches the state register. This asks
 * the other question: is the new file an ORDINARY weekly change, safe to put
 * live with nobody looking? The register itself can have a bad day, and then a
 * perfectly matching copy would still be wrong.
 *
 * It refuses when the file's shape or source changed, a listing is malformed or
 * doubled, the register's copy is old, or more moved in one go than a normal
 * week moves. (Measured 11-24 to 12-28 2026, FIVE weeks: 10 added, 9 gone, 18
 * renamed or moved, of 1,395.)
 *
 * Exit codes: 0 safe to publish, 1 a person has to look, 2 could not run.
 */
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const LIMITS = {
  minListings: 1000,
  maxAddedShare: 0.03,
  maxGoneShare: 0.03,
  maxMovedShare: 0.05, // renamed, new street, or new pin
  maxDetailShare: 0.05, // phone, owner, licence type... A new expiry date is a renewal: not counted
  maxRegisterAgeDays: 7,
};

const FILE_KEYS = ["source", "sourceUrl", "licenseNote", "dataRefreshedDate", "fetchedAt", "count", "addressWithheldCount", "listings"];
const FIXED_KEYS = ["source", "sourceUrl", "licenseNote"];
const CA_BOX = { latMin: 32.5, latMax: 42.1, lngMin: -124.5, lngMax: -114.1 };
const PLACE_KEYS = ["name", "street", "city", "lat", "lng"];
const DETAIL_KEYS = ["legalName", "state", "county", "zip", "phone", "access", "storefront", "delivery", "licenseType"];
const MAX_TEXT = 200;
const MAX_SHOWN = 10;
const DAY_MS = 86_400_000;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

const isText = (v) => typeof v === "string" && v.length <= MAX_TEXT && !/[<>\u0000-\u001f\u007f]/.test(v);
const isPin = (lat, lng) =>
  (lat === null && lng === null) ||
  (Number.isFinite(lat) && Number.isFinite(lng) &&
    lat >= CA_BOX.latMin && lat <= CA_BOX.latMax && lng >= CA_BOX.lngMin && lng <= CA_BOX.lngMax);

/** Every field the page shows, and what it has to look like. */
const FIELDS = {
  id: (v) => typeof v === "string" && /^C\d{1,2}-\d{7}-LIC$/.test(v),
  name: (v) => isText(v) && v.trim() !== "",
  legalName: isText,
  city: isText,
  state: (v) => v === "CA",
  county: isText,
  zip: (v) => typeof v === "string" && /^\d{5}$/.test(v),
  street: isText,
  lat: (v, l) => isPin(v, l.lng),
  lng: (v, l) => isPin(l.lat, v),
  phone: (v) => v === "" || (typeof v === "string" && /^\(\d{3}\) \d{3}-\d{4}$/.test(v)), // it becomes a link people tap
  access: (v) => ["rec", "med", "both"].includes(v),
  storefront: (v) => typeof v === "boolean",
  delivery: (v) => typeof v === "boolean",
  licenseType: isText,
  expires: (v, _l, today) => v === "" || (typeof v === "string" && DATE.test(v) && v >= today),
};

const sameKeys = (o, keys) => JSON.stringify(Object.keys(o).sort()) === JSON.stringify([...keys].sort());

function listingProblem(l, today) {
  if (!l || typeof l !== "object" || !sameKeys(l, Object.keys(FIELDS))) return "its fields are not the ones the page knows";
  const bad = Object.keys(FIELDS).filter((k) => !FIELDS[k](l[k], l, today));
  return bad.length ? "bad " + bad.join(", ") : "";
}

/** @returns {{problems: string[], change: {added: number, gone: number, moved: number, details: number}}} */
export function check(live, next, now = new Date()) {
  const none = { added: 0, gone: 0, moved: 0, details: 0 };
  if (!Array.isArray(live?.listings) || !live.listings.length) return { problems: ["the live file has no listings to compare with"], change: none };
  if (!Array.isArray(next?.listings)) return { problems: ["the new file has no listings"], change: none };

  const problems = [];
  const today = now.toISOString().slice(0, 10);
  if (!sameKeys(next, FILE_KEYS)) problems.push("the file's own fields changed: " + Object.keys(next).join(", "));
  for (const k of FIXED_KEYS) if (next[k] !== live[k]) problems.push("'" + k + "' changed");
  if (next.count !== next.listings.length) problems.push("the count says " + next.count + ", the file holds " + next.listings.length);
  if (next.listings.length < LIMITS.minListings) problems.push("only " + next.listings.length + " listings (at least " + LIMITS.minListings + " expected)");

  const age = (now - new Date(next.dataRefreshedDate)) / DAY_MS;
  if (!(age <= LIMITS.maxRegisterAgeDays && age > -2)) problems.push("the state register's own date is off: " + next.dataRefreshedDate);

  const malformed = next.listings.map((l) => ({ id: l?.id, why: listingProblem(l, today) })).filter((x) => x.why);
  for (const m of malformed.slice(0, MAX_SHOWN)) problems.push("listing " + m.id + ": " + m.why);
  if (malformed.length > MAX_SHOWN) problems.push("and " + (malformed.length - MAX_SHOWN) + " more malformed listings");

  const before = new Map(live.listings.map((l) => [l.id, l]));
  const after = new Map(next.listings.map((l) => [l?.id, l]));
  if (after.size !== next.listings.length) problems.push(next.listings.length - after.size + " licence number(s) listed twice");

  const countChanged = (keys) => [...after].filter(([id, l]) => before.has(id) && keys.some((k) => before.get(id)[k] !== l[k])).length;
  const change = {
    added: [...after.keys()].filter((id) => !before.has(id)).length,
    gone: [...before.keys()].filter((id) => !after.has(id)).length,
    moved: countChanged(PLACE_KEYS),
    details: countChanged(DETAIL_KEYS),
  };
  const over = (n, share) => n > Math.floor(before.size * share);
  if (over(change.added, LIMITS.maxAddedShare)) problems.push(change.added + " shops added at once, more than a normal week");
  if (over(change.gone, LIMITS.maxGoneShare)) problems.push(change.gone + " shops gone at once, more than a normal week");
  if (over(change.moved, LIMITS.maxMovedShare)) problems.push(change.moved + " shops renamed or moved at once, more than a normal week");
  if (over(change.details, LIMITS.maxDetailShare)) problems.push(change.details + " shops with a new phone, owner or licence type at once, more than a normal week");
  return { problems, change };
}

function main() {
  const [liveFile, nextFile] = process.argv.slice(2);
  if (!liveFile || !nextFile) throw new Error("usage: publish-guard.mjs <live ca.json> <new ca.json>");
  const { problems, change } = check(JSON.parse(readFileSync(liveFile, "utf8")), JSON.parse(readFileSync(nextFile, "utf8")));
  console.log("Change: " + change.added + " added, " + change.gone + " gone, " + change.moved + " renamed or moved, " + change.details + " with other details changed");
  for (const p of problems) console.log("  STOP " + p);
  console.log(problems.length ? "NOT SAFE to publish without a person" : "SAFE to publish");
  return problems.length ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.exit(main());
  } catch (error) {
    console.error("GUARD COULD NOT RUN: " + (error?.message ?? error));
    process.exit(2);
  }
}
