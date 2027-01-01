// Uses a running box the way a person does: sign in, browse the catalog, run SQL.
//
//   OPTERYX_ADMIN_PASSWORD=... node tests/browser_check.mjs [studio URL]
//
// Needs the npm package `playwright` and its Chromium; see docs/reference.md.
import assert from "node:assert/strict";
import { chromium } from "playwright";

const studio = process.argv[2] || "http://localhost:8080";
const password = process.env.OPTERYX_ADMIN_PASSWORD;
assert(password, "set OPTERYX_ADMIN_PASSWORD");

const browser = await chromium.launch();
const page = await browser.newPage();
page.setDefaultTimeout(30_000);

// A box may have no internet, so Studio must work with every other host blocked.
await page.route(
  (url) => url.hostname !== new URL(studio).hostname,
  (route) => route.abort(),
);
const pageErrors = [];
page.on("pageerror", (error) => pageErrors.push(error.message));

const step = (name) => console.log(`ok - ${name}`);
const results = page.locator("#results-table");

async function runSql(sql) {
  await page.locator(".monaco-editor .view-lines").first().click();
  await page.keyboard.press("ControlOrMeta+A");
  await page.keyboard.insertText(sql);
  const answer = page.waitForResponse((r) => r.url().endsWith("/api/v1/query"));
  await page.click("#run-query-btn");
  return (await answer).json();
}

try {
  await page.goto(`${studio}/studio/index.html`);
  await page.waitForURL("**/login.html");
  step("Studio asks a stranger to sign in");

  await page.fill("#username", "admin");
  await page.fill("#password", `${password}-wrong`);
  await page.click("#submit");
  await page.getByText("invalid credentials").waitFor();
  step("a wrong password is refused");

  await page.fill("#password", password);
  await page.click("#submit");
  await page.waitForURL("**/studio/index.html");
  step("the right password opens Studio");

  await page.getByText("demo", { exact: true }).first().click();
  await page.getByText("orders", { exact: true }).first().waitFor();
  step("the catalog lists the demo tables");

  await runSql("SELECT name FROM main.demo.planets WHERE id = 5");
  await results.getByText("Jupiter", { exact: true }).waitFor();
  step("an Iceberg query shows its rows");

  const refused = await runSql("DROP TABLE main.demo.planets");
  assert.equal(refused.status, "FAILED");
  assert.match(refused.error_message, /read-only/);
  await runSql("SELECT COUNT(*) + 1000 AS n FROM main.demo.planets");
  await results.getByText("1008", { exact: true }).waitFor();
  step("DROP TABLE is refused and the table is still there");

  assert.deepEqual(pageErrors, []);
  step("no script errors on the page");
} catch (error) {
  await page.screenshot({ path: "browser-check.png" });
  throw error;
} finally {
  await browser.close();
}
