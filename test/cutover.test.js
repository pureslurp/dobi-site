const { test } = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");

const root = path.join(__dirname, "..");
const read = (f) => fs.readFileSync(path.join(root, f), "utf8");
const pages = fs.readdirSync(root).filter((f) => f.endsWith(".html"));

test("homepage digital buy buttons go to Stripe checkout with the four edition slugs", () => {
  const html = read("index.html");
  const buy = html.slice(html.indexOf('id="buy-btn-os"'), html.indexOf("</article>", html.indexOf('id="buy-btn-os"')));
  const hrefs = [...buy.matchAll(/href="([^"]+)"/g)].map((m) => m[1]);
  assert.deepStrictEqual(hrefs, ["checkout.html?edition=mac", "checkout.html?edition=windows",
    "checkout.html?edition=mac-ssd", "checkout.html?edition=windows-ssd"]);
  assert.doesNotMatch(buy, /target="_blank"/);
  for (const [attr, ed] of [["mac-pc", "mac"], ["mac-ssd", "mac-ssd"], ["windows-pc", "windows"], ["windows-ssd", "windows-ssd"]]) {
    assert.match(buy, new RegExp(`data-${attr}-url="checkout\\.html\\?edition=${ed}"`));
  }
  // every slug is one the checkout page accepts
  const editions = JSON.parse(read("checkout.html").match(/DIGITAL_EDITIONS = (\[[^\]]*\])/)[1]);
  for (const h of hrefs) assert.ok(editions.includes(h.split("=")[1]), h);
});

test("no page mentions Gumroad", () => {
  for (const f of pages) {
    const src = read(f);
    assert.doesNotMatch(src, /gumroad/i, f);
  }
});

test("Black Friday has ended: no sale script, no $49, no offer codes", () => {
  assert.strictEqual(fs.existsSync(path.join(root, "static/black-friday.js")), false);
  for (const f of pages) {
    const src = read(f);
    assert.doesNotMatch(src, /black-friday\.js|offer_code|BLACKFRIDAY|\$49/, f);
  }
});

test("FAQ and refund copy: US only, plus tax, two emails, refund revokes", () => {
  const faq = read("faq.html");
  assert.match(faq, /sold to US billing addresses only/);
  assert.match(faq, /\$69, plus sales tax/);
  assert.match(faq, /two emails: one from DoBi Support with your license key and a download link/);
  assert.match(faq, /payment receipt from Stripe/);
  assert.match(faq, /full refund \(or a payment dispute\) turns off that order's download link/);
  assert.doesNotMatch(faq, /international|worldwide|any country/i);
  const refund = read("refund.html");
  assert.match(refund, /A partial refund doesn't\./);
  assert.doesNotMatch(refund, /revoke your license, so reach out/);
});

test("returns: no free return shipping; SSD return postage is the buyer's", () => {
  const buyerPays =
    /Return shipping isn't prepaid; you're responsible for shipping the drive back if you return it\./;
  const freeReturnOffers =
    /free return|prepaid return|return shipping label at no cost|provide a return shipping label|we'll provide a return/i;
  for (const f of pages) {
    const src = read(f);
    assert.doesNotMatch(src, freeReturnOffers, f);
  }
  const faq = read("faq.html");
  const refund = read("refund.html");
  assert.match(faq, buyerPays);
  assert.match(refund, buyerPays);
});
