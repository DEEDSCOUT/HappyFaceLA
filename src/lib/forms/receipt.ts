type Receipt = {
  ok: true;
  received: true;
  persisted: true;
  leadId: string;
  website_lead_id?: string;
  duplicate?: boolean;
};

/** A positive HTTP status, a spam decoy or an inconsistent identity cannot confirm receipt. */
export function validReceipt(value: unknown): value is Receipt {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return record.ok === true && record.received === true && record.persisted === true &&
    typeof record.leadId === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(record.leadId) &&
    (!("website_lead_id" in record) || record.website_lead_id === record.leadId);
}
