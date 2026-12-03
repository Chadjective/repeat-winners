// Screenshots of every page at desktop and phone width; reports console errors
// and sideways scrolling. Usage: node scripts/screenshots.cjs http://localhost:3000 [prefix] [wallet]
const { chromium } = require("playwright");
const base = process.argv[2] || "http://localhost:3000";
const prefix = process.argv[3] || "";
const wallet = process.argv[4];
const pages = [["board", "#/"], ["held", "#/held"], ["about", "#/about"]];
if (wallet) pages.push(["wallet", `#/wallet/${wallet}`]);
(async () => {
  const browser = await chromium.launch();
  for (const [w, h, tag] of [[1200, 900, "desktop"], [390, 844, "phone"]]) {
    const ctx = await browser.newContext({ viewport: { width: w, height: h } });
    const page = await ctx.newPage();
    const errors = [];
    page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
    page.on("pageerror", (e) => errors.push(String(e)));
    for (const [name, hash] of pages) {
      await page.goto(`${base}/${hash}`);
      await page.waitForTimeout(1500);
      const sw = await page.evaluate(() => document.documentElement.scrollWidth);
      await page.screenshot({ path: `screenshots/${prefix}${name}-${tag}.png`, fullPage: true });
      console.log(`${prefix}${name}-${tag}: scrollWidth ${sw} (viewport ${w})${sw > w ? " SIDEWAYS SCROLL" : ""}`);
    }
    if (errors.length) console.log(`console errors (${tag}):`, errors);
    await ctx.close();
  }
  await browser.close();
})();
