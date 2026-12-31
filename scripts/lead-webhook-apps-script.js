/**
 * Legacy lead receiver retained for fallback use only.
 * If separately authorized, configure LEAD_WEBHOOK_SECRET in Script Properties
 * with a random secret of at least 32 characters. Only a trusted server should
 * send the matching webhookSecret in the JSON body over HTTPS. Keep this value
 * out of URLs, client-side forms, lead fields, logs and sheet rows.
 *
 * SHEET COLUMNS (auto-created on first lead if sheet is missing)
 * Lead ID | Submitted At | First Name | Last Name | Phone | Email |
 * Event Date | Event Time | Event City | Address | Event Type |
 * Guest Count | Children Count | Services | Budget | Message |
 * Source Page | UTM Source | UTM Medium | UTM Campaign |
 * UTM Term | UTM Content | GCLID | FBCLID | MSCLKID | Consent |
 * Lead Source | Campaign | Selected Package | Organization / Venue |
 * Package Interest | Painting Window | Venue Permission Confirmed |
 * Invoice / COI Need
 */

// ── Configure these two values ──────────────────────────────────────────────
var SHEET_ID = "YOUR_GOOGLE_SHEET_ID_HERE";
var NOTIFICATION_EMAIL = "YOUR_EMAIL_HERE";

// Name of the tab within the spreadsheet where leads are written.
var SHEET_NAME = "Leads";
// ────────────────────────────────────────────────────────────────────────────

var LEAD_HEADERS = [
  "Lead ID", "Submitted At",
  "First Name", "Last Name", "Phone", "Email",
  "Event Date", "Event Time", "Event City", "Address",
  "Event Type", "Guest Count", "Children Count",
  "Services", "Budget", "Message",
  "Source Page", "UTM Source", "UTM Medium", "UTM Campaign",
  "UTM Term", "UTM Content", "GCLID", "FBCLID", "MSCLKID",
  "Consent",
  "Lead Source", "Campaign", "Selected Package",
  "Organization / Venue", "Package Interest", "Painting Window",
  "Venue Permission Confirmed", "Invoice / COI Need"
];

function authorizedWebhook_(token) {
  var secret = PropertiesService.getScriptProperties().getProperty("LEAD_WEBHOOK_SECRET");
  if (typeof secret !== "string" || !/^\S{32,256}$/.test(secret) ||
      typeof token !== "string" || !/^\S{32,256}$/.test(token)) {
    return false;
  }

  // Compare all 32 bytes, independent of the first differing character.
  function digest(value) {
    return Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, value, Utilities.Charset.UTF_8);
  }
  var expected = digest(secret);
  var supplied = digest(token);
  var difference = 0;
  for (var i = 0; i < 32; i++) {
    difference |= expected[i] ^ supplied[i];
  }
  return difference === 0;
}

function doPost(e) {
  try {
    var payload = JSON.parse(e.postData.contents);
    if (!payload || !authorizedWebhook_(payload.webhookSecret)) {
      return jsonResponse({ ok: false, error: "Unauthorized" });
    }
    var lead = payload.lead || {};
    var leadId = payload.leadId || generateId();
    var submittedAt = payload.submittedAt || new Date().toISOString();

    appendLeadToSheet(leadId, submittedAt, lead);
    sendLeadEmail(leadId, submittedAt, lead);

    return jsonResponse({ ok: true, leadId: leadId });
  } catch (err) {
    // A parse failure can contain a fragment of the request or its secret.
    return jsonResponse({ ok: false, error: "Lead processing failed" });
  }
}

function literalCell_(value) {
  var text = String(value == null ? "" : value);
  return /^\s*[=+\-@\t\r\n]/.test(text) ? "'" + text : text;
}

// ── Sheet writer ─────────────────────────────────────────────────────────────

function appendLeadToSheet(leadId, submittedAt, lead) {
  var ss = SpreadsheetApp.openById(SHEET_ID);
  var sheet = ss.getSheetByName(SHEET_NAME);

  if (!sheet) {
    sheet = ss.insertSheet(SHEET_NAME);
  }

  ensureLeadHeader(sheet);

  var services = (lead.services_requested || []).join(", ");
  var valuesByHeader = {
    "Lead ID": leadId,
    "Submitted At": submittedAt,
    "First Name": lead.first_name || "",
    "Last Name": lead.last_name || "",
    "Phone": lead.phone || "",
    "Email": lead.email || "",
    "Event Date": lead.event_date || "",
    "Event Time": lead.event_start_time || "",
    "Event City": lead.event_city || "",
    "Address": lead.event_address_or_cross_streets_optional || "",
    "Event Type": lead.event_type || "",
    "Guest Count": lead.estimated_guest_count || "",
    "Children Count": lead.children_count_optional || "",
    "Services": services,
    "Budget": lead.budget_range || "",
    "Message": lead.message || "",
    "Source Page": lead.source_page || "",
    "UTM Source": lead.utm_source || "",
    "UTM Medium": lead.utm_medium || "",
    "UTM Campaign": lead.utm_campaign || "",
    "UTM Term": lead.utm_term || "",
    "UTM Content": lead.utm_content || "",
    "GCLID": lead.gclid || "",
    "FBCLID": lead.fbclid || "",
    "MSCLKID": lead.msclkid || "",
    "Consent": lead.consent_to_contact ? "Yes" : "No",
    "Lead Source": lead.lead_source || "",
    "Campaign": lead.campaign || "",
    "Selected Package": lead.selected_package || "",
    "Organization / Venue": lead.organization_venue_name || "",
    "Package Interest": lead.package_interest || "",
    "Painting Window": lead.painting_window || "",
    "Venue Permission Confirmed": lead.venue_permission_confirmed || "",
    "Invoice / COI Need": lead.need_invoice_coi || ""
  };

  sheet.appendRow(buildLeadRow(sheet, valuesByHeader).map(literalCell_));
}

function ensureLeadHeader(sheet) {
  var lastColumn = Math.max(sheet.getLastColumn(), 1);
  var existing = sheet.getRange(1, 1, 1, lastColumn).getValues()[0];
  var hasAnyHeader = existing.some(function (value) {
    return String(value || "").trim() !== "";
  });

  if (!hasAnyHeader) {
    sheet.getRange(1, 1, 1, LEAD_HEADERS.length).setValues([LEAD_HEADERS.map(literalCell_)]);
    sheet.getRange(1, 1, 1, LEAD_HEADERS.length).setFontWeight("bold");
    sheet.setFrozenRows(1);
    return;
  }

  var existingNames = {};
  existing.forEach(function (value) {
    var header = String(value || "").trim();
    if (header) {
      existingNames[header] = true;
    }
  });

  var missingHeaders = LEAD_HEADERS.filter(function (header) {
    return !existingNames[header];
  });

  if (!missingHeaders.length) {
    sheet.getRange(1, 1, 1, Math.max(sheet.getLastColumn(), LEAD_HEADERS.length)).setFontWeight("bold");
    sheet.setFrozenRows(1);
    return;
  }

  var appendStartColumn = sheet.getLastColumn() + 1;
  sheet.getRange(1, appendStartColumn, 1, missingHeaders.length).setValues([missingHeaders.map(literalCell_)]);
  sheet.getRange(1, 1, 1, appendStartColumn + missingHeaders.length - 1).setFontWeight("bold");
  sheet.setFrozenRows(1);
}

function buildLeadRow(sheet, valuesByHeader) {
  var headers = sheet
    .getRange(1, 1, 1, sheet.getLastColumn())
    .getValues()[0]
    .map(function (value) {
      return String(value || "").trim();
    });

  return headers.map(function (header) {
    return Object.prototype.hasOwnProperty.call(valuesByHeader, header) ? valuesByHeader[header] : "";
  });
}

// ── Email notification ────────────────────────────────────────────────────────

function sendLeadEmail(leadId, submittedAt, lead) {
  var services = (lead.services_requested || []).join(", ") || "Not specified";
  var name = ((lead.first_name || "") + " " + (lead.last_name || "")).trim();
  var subject = "New Lead: " + name + " — " + (lead.event_type || "Event") + " in " + (lead.event_city || "unknown city");

  var body = [
    "New quote request received from happyfacesla.com",
    "",
    "CONTACT INFORMATION",
    "-------------------",
    "Name:   " + name,
    "Email:  " + (lead.email || ""),
    "Phone:  " + (lead.phone || ""),
    "",
    "EVENT DETAILS",
    "-------------",
    "Date:          " + (lead.event_date || ""),
    "Time:          " + (lead.event_start_time || ""),
    "City:          " + (lead.event_city || ""),
    "Address:       " + (lead.event_address_or_cross_streets_optional || "Not provided"),
    "Event Type:    " + (lead.event_type || ""),
    "Guest Count:   " + (lead.estimated_guest_count || ""),
    "Children:      " + (lead.children_count_optional || "Not specified"),
    "Services:      " + services,
    "Budget:        " + (lead.budget_range || "Not specified"),
    "",
    "VENUE / EVENT DETAILS",
    "--------------------",
    "Lead Source:              " + (lead.lead_source || "Not specified"),
    "Campaign:                 " + (lead.campaign || "Not specified"),
    "Selected Package:         " + (lead.selected_package || "Not specified"),
    "Organization / Venue:     " + (lead.organization_venue_name || "Not specified"),
    "Package Interest:         " + (lead.package_interest || "Not specified"),
    "Painting Window:          " + (lead.painting_window || "Not specified"),
    "Venue Permission:         " + (lead.venue_permission_confirmed || "Not specified"),
    "Invoice / COI Need:       " + (lead.need_invoice_coi || "Not specified"),
    "",
    "MESSAGE",
    "-------",
    (lead.message || "None"),
    "",
    "ATTRIBUTION",
    "-----------",
    "Source Page:   " + (lead.source_page || ""),
    "UTM Source:    " + (lead.utm_source || "None"),
    "UTM Medium:    " + (lead.utm_medium || "None"),
    "UTM Campaign:  " + (lead.utm_campaign || "None"),
    "UTM Term:      " + (lead.utm_term || "None"),
    "UTM Content:   " + (lead.utm_content || "None"),
    "GCLID:         " + (lead.gclid || "None"),
    "FBCLID:        " + (lead.fbclid || "None"),
    "",
    "Lead ID:       " + leadId,
    "Submitted At:  " + submittedAt,
  ].join("\n");

  GmailApp.sendEmail(NOTIFICATION_EMAIL, subject, body);
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function generateId() {
  return "lead_" + new Date().getTime() + "_" + Math.random().toString(36).slice(2, 8);
}

function jsonResponse(data) {
  return ContentService
    .createTextOutput(JSON.stringify(data))
    .setMimeType(ContentService.MimeType.JSON);
}
