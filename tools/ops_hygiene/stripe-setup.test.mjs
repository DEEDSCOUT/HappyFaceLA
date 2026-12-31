import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { runSetup } from "../../scripts/stripe-setup.mjs";

const approved = ["--apply", "--owner-approved"];
const keyFor = (mode, kind = "sk") => [kind, mode, randomBytes(20).toString("hex")].join("_");

test("default and explicit plan are offline and do not load secrets", async () => {
  const forbidden = () => assert.fail("unexpected configuration or SDK access");
  await runSetup([], forbidden, forbidden);
  await runSetup(["--dry-run"], forbidden, forbidden);
});

test("incomplete, duplicate or ambiguous approvals stop before configuration", async () => {
  const forbidden = () => assert.fail("configuration accessed without approval");
  for (const args of [
    ["--apply"], ["--owner-approved"], ["--live"], ["--apply", "--live"],
    ["--live", "--owner-approved"], [...approved, "--dry-run"],
    [...approved, "--apply"], [...approved, "--anything"], ["--apply", "--owner-approved=false"],
  ]) {
    await assert.rejects(runSetup(args, forbidden, forbidden), /Refusing Stripe setup/);
  }
});

test("missing, unknown and mode-mismatched keys fail before SDK creation", async () => {
  for (const [args, key] of [
    [approved, undefined], [approved, ""], [approved, keyFor("live", "pk")],
    [approved, keyFor("live")], [approved, keyFor("live", "rk")],
    [[...approved, "--live"], keyFor("test")], [[...approved, "--live"], keyFor("unknown")],
  ]) {
    await assert.rejects(
      runSetup(args, () => ({ STRIPE_SECRET_KEY: key }), () => assert.fail("unexpected SDK access")),
      /matching the approved mode/
    );
  }
});

test("only complete mode-specific approvals reach the three setup steps on a fake SDK", async () => {
  for (const mode of ["test", "live"]) {
    const key = keyFor(mode, mode === "test" ? "sk" : "rk");
    const actions = [];
    const empty = async () => ({ data: [] });
    const record = (id) => async (data) => {
      actions.push([id, data]);
      return { ...data, id };
    };
    const sdk = {
      products: { search: empty, create: record("product") },
      prices: { list: empty, create: record("price") },
      paymentLinks: { list: empty, create: record("link") },
    };
    const args = mode === "live" ? [...approved, "--live"] : approved;
    await runSetup(args, () => ({ STRIPE_SECRET_KEY: key }), (received) => {
      assert.equal(received, key);
      return sdk;
    });
    assert.deepEqual(actions.map(([id]) => id), ["product", "price", "link"]);
    assert.equal(actions[1][1].product, "product");
    assert.equal(actions[1][1].unit_amount, 5000);
    assert.deepEqual(actions[2][1].line_items, [{ price: "price", quantity: 1 }]);
  }
});
