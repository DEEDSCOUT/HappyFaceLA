import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

const script = readFileSync(new URL("../../scripts/lead-webhook-apps-script.js", import.meta.url), "utf8");
const secret = randomBytes(32).toString("hex");

function receiver(configured) {
  const effects = [];
  const rows = [];
  const context = {
    PropertiesService: {
      getScriptProperties: () => ({
        getProperty(name) {
          assert.equal(name, "LEAD_WEBHOOK_SECRET");
          return configured;
        },
      }),
    },
    Utilities: {
      DigestAlgorithm: { SHA_256: "sha256" },
      Charset: { UTF_8: "utf8" },
      computeDigest: (name, text, charset) => Array.from(createHash(name).update(text, charset).digest()),
    },
    ContentService: {
      MimeType: { JSON: "json" },
      createTextOutput: (value) => ({ setMimeType: () => JSON.parse(value) }),
    },
    GmailApp: { sendEmail: () => effects.push("mail") },
    SpreadsheetApp: {
      openById() {
        effects.push("open");
        return { getSheetByName: () => ({
          getLastColumn: () => context.LEAD_HEADERS.length,
          getRange: () => ({ getValues: () => [context.LEAD_HEADERS], setFontWeight() {} }),
          setFrozenRows() {},
          appendRow: (values) => rows.push(Object.fromEntries(
            context.LEAD_HEADERS.map((header, i) => [header, values[i]])
          )),
        }) };
      },
    },
  };
  runInNewContext(script, context);
  const send = (body) => context.doPost({ postData: { contents: body } });
  return { send, effects, rows, literal: context.literalCell_ };
}

test("missing configuration, bad tokens and malformed JSON never reach storage or mail", () => {
  for (const [configured, token] of [
    [undefined, undefined], ["", ""], [" ".repeat(48), " ".repeat(48)], ["short", "short"],
    [secret, undefined], [secret, null], [secret, ""], [secret, [secret]], [secret, secret + "x"],
    [secret, randomBytes(32).toString("hex")],
  ]) {
    const { send, effects, rows } = receiver(configured);
    assert.equal(send(JSON.stringify({ webhookSecret: token, lead: {} })).ok, false);
    const malformed = send('{"webhookSecret":"' + secret + '"');
    assert.equal(malformed.ok, false);
    assert.equal(JSON.stringify(malformed).includes(secret), false);
    assert.deepEqual(effects, []);
    assert.deepEqual(rows, []);
  }
});

test("authenticated append protects top-level and nested fields, including joined services", () => {
  const { send, effects, rows } = receiver(secret);
  const result = send(JSON.stringify({
    webhookSecret: secret, leadId: " =1", submittedAt: "\tdate",
    lead: { first_name: "Pat", last_name: "-1", phone: "+123", event_city: "  @city",
      services_requested: ["=1", "ordinary"], message: "  \rmessage", consent_to_contact: true },
  }));
  assert.equal(result.ok, true);
  assert.deepEqual(effects, ["open", "mail"]);
  assert.equal(rows.length, 1);
  const [row] = rows;
  for (const [field, text] of Object.entries({
    "Lead ID": "' =1", "Submitted At": "'\tdate", "First Name": "Pat", "Last Name": "'-1",
    Phone: "'+123", "Event City": "'  @city", Services: "'=1, ordinary", Message: "'  \rmessage",
    Consent: "Yes",
  })) assert.equal(row[field], text);
  assert.equal(JSON.stringify(row).includes(secret), false);
});

test("formula markers and leading controls are quoted, including after whitespace", () => {
  const { literal } = receiver(secret);
  for (const prefix of ["=", "+", "-", "@", "\t", "\r", "\n"]) {
    for (const leading of ["", "   ", "\u00a0"]) {
      const input = leading + prefix + "value";
      assert.equal(literal(input), "'" + input);
    }
  }
  assert.equal(literal("Booked + confirmed"), "Booked + confirmed");
  assert.equal(literal("  unchanged"), "  unchanged");
});
