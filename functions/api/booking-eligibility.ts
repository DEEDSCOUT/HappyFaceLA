// POST /api/booking-eligibility — PUBLIC-BOOKING-R13-R4
// Server-side eligibility, pricing, and D1 availability assessment.
// Estimates do not reserve a slot or enable Checkout.

import {
  calculateCapacity, isServiceWindow, resolveKidsCount, supportsPaintingCapacity,
} from '../../src/lib/booking/capacity-engine.ts';
import { assessEligibility } from '../../src/lib/booking/eligibility.ts';
import type { D1Database } from '../../src/lib/booking/availability-types.ts';
import { findEligibleAvailabilitySlot } from '../../src/lib/booking/availability-store.ts';
import {
  readJsonObject,
  validateAvailabilityLookupRequest,
} from '../../src/lib/booking/availability-validation.ts';
import { paymentDeniedUnknown } from '../../src/lib/booking/payment-gate.ts';

type Env = {
  AVAILABILITY_D1?: D1Database;
};

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  });
}

export const onRequestPost = async (context: { request: Request; env: Env }): Promise<Response> => {
  // Fixed lookup fields plus up to six small inspiration records.
  const body = await readJsonObject(context.request, 16 * 1024);
  if (!body.ok) return json({ ok: false, error: body.error }, body.status ?? 400);

  const parsed = validateAvailabilityLookupRequest(body.value);
  if (!parsed.ok) return json({ ok: false, error: parsed.error }, 400);

  const {
    eventType,
    services,
    kidsCountBucket,
    kidsCountActual,
    designStyle,
    durationMinutes,
    travelMiles,
  } = parsed.value;

  if (durationMinutes !== 60 && !isServiceWindow(durationMinutes)) {
    return json({ ok: false, error: 'Choose a service window in 30-minute increments starting at 90 minutes.' }, 400);
  }
  const kidsCount = resolveKidsCount(kidsCountBucket, kidsCountActual);
  // Keep the requested window even if we cannot calculate a team or check a slot.
  if (kidsCount === null || !supportsPaintingCapacity(services) || durationMinutes === 60) {
    const reasons: string[] = [];
    if (kidsCount === null) reasons.push('child-count-unknown');
    if (!supportsPaintingCapacity(services)) {
      reasons.push(services.includes('combo') ? 'combo-service' : 'service-not-supported-for-instant-book');
    }
    if (durationMinutes === 60) reasons.push('below-min-duration');
    return json({
      ok: true, status: 'custom-review', reasons,
      capacityResult: { requiredArtistCount: null, serviceWindowMinutes: durationMinutes },
      pricing: null,
      availability: {
        status: 'unknown', canEstimate: false, paymentAllowed: false,
        message: 'We’ll review your requested time and services for a custom quote.',
      },
    });
  }
  const capacity = calculateCapacity({
    kidsCount,
    designStyle,
    bookedDurationMinutes: durationMinutes,
  });

  const result = assessEligibility({
    eventType,
    services,
    kidsCount,
    designStyle,
    durationMinutes,
    travelMiles,
    capacityResult: capacity,
  });

  const lookup = result.status === 'instant-book'
    ? await findEligibleAvailabilitySlot(context.env.AVAILABILITY_D1, {
        ...parsed.value,
        requiredCapacityUnits: capacity.requiredArtistCount,
      })
    : null;
  const availability = lookup?.response ?? paymentDeniedUnknown();
  const canEstimate = availability.status === 'confirmed' || lookup?.noMatchingSlot === true;

  return json({
    ok: true,
    status: result.status,
    reasons: result.reasons,
    capacityResult: {
      requiredArtistCount: capacity.requiredArtistCount,
      serviceWindowMinutes: capacity.serviceWindowMinutes,
    },
    pricing: canEstimate && result.pricing
      ? {
          eventTotalCents: result.pricing.eventTotalCents,
          retainerCents: result.pricing.retainerCents,
          travelFeeCents: result.pricing.travelFeeCents,
          pricingModel: result.pricing.pricingModel,
        }
      : null,
    availability: {
      status: availability.status,
      canEstimate,
      paymentAllowed: result.status === 'instant-book' && availability.paymentAllowed,
      message: availability.customerMessage,
      ...(availability.safeSlotId ? { safeSlotId: availability.safeSlotId } : {}),
    },
  });
};
