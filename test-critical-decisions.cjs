const assert = require("node:assert/strict");
const { test } = require("node:test");
const { resolve } = require("node:path");
const { pathToFileURL } = require("node:url");
const { chromium } = require("playwright");

test("critical decisions, debriefing, aggregate analytics and attestation", async t => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const externalRequests = [];
  const pageErrors = [];
  page.on("pageerror", error => pageErrors.push(error));
  await page.route(/^https?:/, route => {
    externalRequests.push(route.request().url());
    return route.abort();
  });
  const gameUrl = pathToFileURL(resolve(process.env.GSV_TEST_ROOT || __dirname, "index.html"));
  await page.goto(gameUrl.href);
  const cases = await page.evaluate(() => CASES.map(c => c.steps.map(s => s.correct)));
  assert.equal(cases.length, 9);
  assert.ok(cases.every(steps => steps.length === 4));
  const gameState = () => page.evaluate(() => JSON.parse(window.render_game_to_text()));
  const events = () => page.evaluate(() => (window.plausible.q || []).map(args => Array.from(args)));
  const read = selector => page.locator(selector).textContent();

  async function start(index, replay = false) {
    await page.click("#nav-home");
    await page.click(`.case-card [data-start="${index}"]`);
    if (replay) await page.click("#confirm-restart");
  }

  async function answer(choices) {
    for (const index of choices) await page.check(`input[name=answer][value="${index}"]`);
    await page.click("#validate");
  }

  async function finish(index, stepWithError, choices, onError = async () => {}) {
    for (const [step, correct] of cases[index].entries()) {
      await answer(step === stepWithError ? choices : correct);
      if (step === stepWithError) await onError();
      await page.click("#next");
    }
  }

  async function attestation(label) {
    await page.click("#nav-results");
    await page.click("#attest");
    assert.equal(await read(".sga-badge"), `Palier : ${label}`);
  }

  await t.test("35/36 after common waiting room excludes excellence; successful replay restores it", async () => {
    for (const index of cases.keys()) {
      await start(index);
      if (index !== 1) {
        await finish(index);
        continue;
      }
      await finish(index, 3, [1], async () => {
        assert.match(await read(".feedback h3"), /critique/);
        assert.match(await read('label:has(input[value="1"]) .option-mark'), /erreur critique/);
        await page.click("#back-home");
        await page.click('[data-resume="1"]');
        assert.match(await read(".feedback h3"), /critique/);
      });
      assert.match(await read(".review-row:last-child .tag"), /critique/);
    }

    const { score, criticalErrors, completed } = await gameState();
    assert.deepEqual({ score, criticalErrors, completed }, { score: 35, criticalErrors: 1, completed: 9 });
    await attestation("Participation");
    assert.match(await read(".result-intro p"), /1 erreur critique repérée/);
    assert.deepEqual((await events()).filter(([name]) => name.startsWith("Dossier 02") && name.includes("critique")), [
      ["Dossier 02 erreur critique"], ["Dossier 02 bilan avec erreur critique"]
    ]);
    await page.click(".sga-no");

    await start(1, true);
    assert.equal((await gameState()).criticalErrors, 1);
    await finish(1);
    assert.equal((await gameState()).score, 36);
    assert.equal((await gameState()).criticalErrors, 0);
    await attestation("Réussite avec excellence");
    await page.click(".sga-no");
  });

  await t.test("target options and omissions agree across feedback, debriefing and counters", async () => {
    const scenarios = [
      { index: 0, step: 3, choices: [1], critical: true },
      { index: 0, step: 3, choices: [2], critical: false },
      { index: 0, step: 3, choices: [3], critical: false },
      { index: 1, step: 3, choices: [3], critical: true },
      { index: 1, step: 3, choices: [2], critical: false },
      { index: 2, step: 0, choices: [2], critical: true },
      { index: 2, step: 0, choices: [1], critical: false },
      { index: 2, step: 0, choices: [3], critical: false },
      { index: 8, step: 1, choices: [0, 1, 2, 4], critical: true },
      { index: 8, step: 1, choices: [1, 2], critical: true },
      { index: 8, step: 1, choices: [0, 2], critical: true },
      { index: 8, step: 1, choices: [2, 4], critical: true, optionLabels: 3 },
      { index: 8, step: 1, choices: [0, 1], critical: false },
      { index: 8, step: 1, choices: [0, 1, 2, 3], critical: false },
      { index: 8, step: 0, choices: [2], critical: true, optionLabels: 0 }
    ];
    for (const { index, step, choices, critical, optionLabels = Number(critical) } of scenarios) {
      const code = String(index + 1).padStart(2, "0");
      const context = `dossier ${code}, decision ${step + 1}, choices ${choices.join(",")}`;
      const before = (await events()).length;
      await start(index, true);
      await finish(index, step, choices, async () => {
        assert.equal((await read(".feedback h3")).includes("critique"), critical, context);
        const marks = await page.locator(".option-mark").allTextContents();
        assert.equal(marks.filter(mark => mark.includes("erreur critique")).length, optionLabels, context);
      });
      const row = page.locator(".review-row .tag").nth(step);
      assert.equal((await row.textContent()).includes("critique"), critical, context);
      assert.match(await read(".result-number"), /3\s*\/\s*4/, context);
      const eventNames = (await events()).slice(before).map(([name]) => name);
      assert.equal(eventNames.filter(name => name === `Dossier ${code} erreur critique`).length, Number(critical), context);
      assert.ok(eventNames.includes(`Dossier ${code} bilan ${critical ? "avec" : "sans"} erreur critique`), context);
    }
  });

  await t.test("opt-out and attestation keep learner information out of analytics", async () => {
    await page.click("#nav-sources");
    await page.uncheck("#teaching-analytics");
    const before = (await events()).length;
    await start(8, true);
    await finish(8, 1, [2, 4]);
    assert.match(await read(".result-banner"), /^1 point critique/);
    assert.deepEqual((await events()).slice(before), [["Dossier 09 démarré"], ["Dossier 09 terminé"]]);

    await attestation("Participation");
    await page.evaluate(() => { window.print = () => window.dispatchEvent(new Event("afterprint")); });
    await page.fill("#sga-name", "Nom Fictif de Test");
    await page.fill("#sga-fn", "Service Fictif");
    await page.click(".sga-ok");
    assert.deepEqual((await events()).at(-1), ["Attestation · Participation"]);
    assert.deepEqual(await page.evaluate(() => [localStorage.length, sessionStorage.length]), [0, 0]);
    assert.deepEqual(externalRequests.filter(url => !url.startsWith("https://api.fontshare.com/")), []);
    assert.deepEqual(pageErrors, []);
  });
});
