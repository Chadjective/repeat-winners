// Screenshots of every page at desktop and phone width, in dark and light theme;
// reports console errors and sideways scrolling.
// Usage: node scripts/screenshots.cjs http://localhost:3000 [wallet] [mint]
const { chromium } = require("playwright");
const base = process.argv[2] || "http://localhost:3000";
const wallet = process.argv[3];
const mint = process.argv[4];
const pages = [["home", "#/"], ["board", "#/leaderboard"], ["held", "#/held"], ["about", "#/about"], ["copy", "#/copy"]];
if (mint) pages.push(["check", `#/?mint=${mint}`]);
if (wallet) pages.push(["wallet", `#/wallet/${wallet}`]);
(async () => {
  const browser = await chromium.launch();
  for (const theme of ["dark", "light"]) {
    for (const [w, h, tag] of [[1200, 900, "desktop"], [390, 844, "phone"]]) {
      const ctx = await browser.newContext({ viewport: { width: w, height: h } });
      await ctx.addInitScript((t) => { try { localStorage.setItem("avoid-theme", t); } catch (e) {} }, theme);
      const page = await ctx.newPage();
      const errors = [];
      page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
      page.on("pageerror", (e) => errors.push(String(e)));
      for (const [name, hash] of pages) {
        await page.goto(`${base}/${hash}`);
        await page.waitForTimeout(name === "check" ? 9000 : name === "wallet" ? 6000 : 1800);
        const sw = await page.evaluate(() => document.documentElement.scrollWidth);
        const file = `screenshots/${name}-${tag}-${theme}.png`;
        await page.screenshot({ path: file, fullPage: name !== "about" && name !== "board" });
        console.log(`${file}: scrollWidth ${sw} (viewport ${w})${sw > w ? " SIDEWAYS SCROLL" : ""}`);
      }
      if (errors.length) console.log(`console errors (${tag}, ${theme}):`, errors);
      await ctx.close();
    }
  }
  await browser.close();
})();
