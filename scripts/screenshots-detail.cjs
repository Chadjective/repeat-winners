// Close-up screenshots of the wallet page's price charts and the About page's fingerprint section,
// at desktop and phone width in both themes. Usage: node scripts/screenshots-detail.cjs http://localhost:3000 <wallet>
const { chromium } = require("playwright");
const base = process.argv[2] || "http://localhost:3000";
const wallet = process.argv[3];
(async () => {
  const browser = await chromium.launch();
  for (const theme of ["dark", "light"]) {
    for (const [w, tag] of [[1200, "desktop"], [390, "phone"]]) {
      const ctx = await browser.newContext({ viewport: { width: w, height: 900 } });
      await ctx.addInitScript((t) => { try { localStorage.setItem("avoid-theme", t); } catch (e) {} }, theme);
      const page = await ctx.newPage();
      const errors = [];
      page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
      page.on("pageerror", (e) => errors.push(String(e)));
      await page.goto(`${base}/#/wallet/${wallet}`);
      await page.waitForSelector(".pchart-card svg.pchart", { timeout: 20000 });
      await page.waitForTimeout(4000);
      const walletSw = await page.evaluate(() => document.documentElement.scrollWidth);
      const cards = await page.$$(".pchart-card");
      if (cards[0]) {
        await cards[0].scrollIntoViewIfNeeded();
        const box = await cards[0].boundingBox();
        await page.mouse.move(box.x + box.width * 0.4, box.y + 120);
        await page.waitForTimeout(200);
        await cards[0].screenshot({ path: `screenshots/chart-${tag}-${theme}.png` });
      }
      if (cards[1]) await cards[1].screenshot({ path: `screenshots/chart2-${tag}-${theme}.png` });
      await page.goto(`${base}/#/about`);
      await page.waitForSelector("#fp-out h2", { timeout: 20000 });
      await page.click("#fp-check");
      await page.waitForTimeout(1500);
      await (await page.$("#fp-out")).screenshot({ path: `screenshots/fingerprint-${tag}-${theme}.png` });
      const sw = await page.evaluate(() => document.documentElement.scrollWidth);
      console.log(`${tag} ${theme}: wallet scrollWidth ${walletSw}, about scrollWidth ${sw}; ${errors.length ? "errors " + errors.join(" | ") : "no console errors"}; check: ${await page.textContent("#fp-result")}`);
      await ctx.close();
    }
  }
  await browser.close();
})();
