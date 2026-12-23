-- Local staging only. Requires 0007 and the 0008 qrq_ repair. No backfill.
-- Keep contact data, addresses and free text in the original private receipt.
CREATE TABLE website_intake_capacity (
    website_lead_id TEXT PRIMARY KEY NOT NULL REFERENCES website_intake(website_lead_id),
    policy_version TEXT NOT NULL CHECK (policy_version = 'capacity-v2.0'),
    location_mode TEXT NOT NULL CHECK (location_mode IN ('full_address','zip_only')),
    travel_review INTEGER NOT NULL CHECK (travel_review IN (0,1)),
    time_unsure INTEGER NOT NULL CHECK (time_unsure IN (0,1)),
    requested_start_time TEXT,
    requested_end_time TEXT,
    count_mode TEXT NOT NULL CHECK (count_mode IN ('exact','approximate','unsure')),
    participating_children INTEGER CHECK (participating_children > 0),
    all_services TEXT NOT NULL CHECK (all_services IN ('yes','no','unsure')),
    staffing_model TEXT NOT NULL CHECK (staffing_model IN ('multi_skill','dedicated_stations')),
    requested_minutes INTEGER CHECK (requested_minutes > 0),
    booking_minutes INTEGER CHECK (booking_minutes BETWEEN 90 AND 480 AND booking_minutes % 30 = 0),
    minutes_per_child INTEGER CHECK (minutes_per_child IN (5,7,9)),
    children_per_artist INTEGER CHECK (children_per_artist >= 0),
    recommended_artists INTEGER CHECK (recommended_artists > 0),
    coverage_choice TEXT CHECK (coverage_choice IN ('recommended','limited','flexible','manual')),
    selected_artists INTEGER CHECK (selected_artists > 0),
    selected_minutes INTEGER CHECK (selected_minutes > 0),
    selected_capacity INTEGER CHECK (selected_capacity > 0),
    selected_end_time TEXT,
    review_reason TEXT,
    options_json TEXT NOT NULL CHECK (json_valid(options_json) AND json_type(options_json)='array'),
    CHECK ((count_mode='unsure') = (participating_children IS NULL)),
    CHECK ((time_unsure=1) = (requested_minutes IS NULL)),
    CHECK (CASE WHEN coverage_choice IS NULL OR coverage_choice='manual' THEN
        review_reason IS NOT NULL AND selected_artists IS NULL AND selected_minutes IS NULL
        AND selected_capacity IS NULL AND selected_end_time IS NULL
      ELSE
        participating_children IS NOT NULL AND participating_children <= 200 AND time_unsure=0
        AND selected_artists IS NOT NULL AND selected_minutes IS NOT NULL
        AND selected_capacity IS NOT NULL AND selected_end_time IS NOT NULL
        AND booking_minutes IS NOT NULL AND booking_minutes >= selected_minutes
      END)
) STRICT;

-- A constraint failure rolls back the receipt, effects and quote projection
-- before the adapter can receive RETURNING or initiate any dispatch.
CREATE TRIGGER website_intake_project_capacity
AFTER INSERT ON website_intake
WHEN json_extract(NEW.canonical_payload_json, '$.intakeV2.version') = '2'
  AND json_extract(NEW.canonical_payload_json, '$.intakeV2.inquiryType') = 'quote'
BEGIN
    INSERT INTO website_intake_capacity (
        website_lead_id, policy_version, location_mode, travel_review, time_unsure,
        requested_start_time, requested_end_time, count_mode, participating_children,
        all_services, staffing_model, requested_minutes, booking_minutes, minutes_per_child,
        children_per_artist, recommended_artists, coverage_choice, selected_artists,
        selected_minutes, selected_capacity, selected_end_time, review_reason, options_json
    )
    SELECT NEW.website_lead_id,
        json_extract(plan, '$.policyVersion'),
        json_extract(event, '$.locationMode'),
        json_extract(plan, '$.travelReview'),
        json_extract(event, '$.timeUnsure'),
        nullif(json_extract(event, '$.startTime'), ''),
        nullif(json_extract(event, '$.endTime'), ''),
        json_extract(event, '$.countMode'),
        json_extract(event, '$.children'),
        json_extract(event, '$.allServices'),
        json_extract(event, '$.staffingModel'),
        json_extract(plan, '$.requestedMinutes'),
        CASE WHEN choice='flexible' THEN json_extract(selected.value, '$.minutes')
             ELSE json_extract(plan, '$.bookingMinutes') END,
        json_extract(plan, '$.minutesPerChild'),
        json_extract(plan, '$.childrenPerArtist'),
        (SELECT json_extract(value, '$.artists') FROM json_each(plan, '$.options')
           WHERE json_extract(value, '$.id')='recommended'),
        choice,
        json_extract(selected.value, '$.artists'),
        json_extract(selected.value, '$.minutes'),
        json_extract(selected.value, '$.capacity'),
        json_extract(selected.value, '$.endTime'),
        coalesce(json_extract(plan, '$.reviewReason'), CASE WHEN choice IS NULL THEN 'coverage_not_selected' END),
        json_extract(plan, '$.options')
    FROM (
        SELECT json_extract(NEW.canonical_payload_json, '$.intakeV2.event') AS event,
               json_extract(NEW.canonical_payload_json, '$.intakeV2.projection') AS plan,
               json_extract(NEW.canonical_payload_json, '$.intakeV2.coverageChoice') AS choice
    )
    LEFT JOIN json_each(plan, '$.options') AS selected ON json_extract(selected.value, '$.id')=choice;
END;
