-- Local review only. The whole migration must run in one atomic batch.
-- Requires 0011 exactly. Preserve each row including its rowid and keep v2.0
-- constraints for old receipts and a rolled back application. No backfill
-- of selections. No customer details, payments or contact columns here.
-- Abort before replacing anything if the original table gained columns,
-- related schema objects or foreign key dependents since review.
CREATE TABLE quote_upgrade_guard (ok INTEGER NOT NULL CHECK (ok = 1)) STRICT;
INSERT INTO quote_upgrade_guard SELECT
    (SELECT count(*) FROM pragma_table_info('website_intake_capacity')) = 23 AND
    NOT EXISTS (SELECT 1 FROM sqlite_schema WHERE tbl_name='website_intake_capacity' AND type IN ('index','trigger') AND sql IS NOT NULL) AND
    NOT EXISTS (SELECT 1 FROM sqlite_schema WHERE type IN ('view','trigger') AND name <> 'website_intake_project_capacity' AND instr(lower(sql),'website_intake_capacity')>0) AND
    NOT EXISTS (SELECT 1 FROM sqlite_schema WHERE type='table' AND name <> 'website_intake_capacity' AND instr(lower(sql),'website_intake_capacity')>0);

CREATE TABLE website_intake_capacity_next (
    website_lead_id TEXT PRIMARY KEY NOT NULL REFERENCES website_intake(website_lead_id),
    policy_version TEXT NOT NULL CHECK (policy_version IN ('capacity-v2.0','capacity-v2.1')),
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
    booking_minutes INTEGER CHECK (booking_minutes BETWEEN (CASE policy_version WHEN 'capacity-v2.1' THEN 60 ELSE 90 END) AND 480 AND booking_minutes % 30 = 0),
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
    coverage_choices_json TEXT CHECK (coverage_choices_json IS NULL OR (
        policy_version='capacity-v2.1' AND coverage_choice IS NULL AND review_reason IS 'quote_alternatives'
        AND json_valid(coverage_choices_json) AND json(coverage_choices_json) IN (
            '["recommended","limited"]','["recommended","flexible"]',
            '["limited","flexible"]','["recommended","limited","flexible"]'
        )
    )),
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

INSERT INTO website_intake_capacity_next (
    rowid, website_lead_id, policy_version, location_mode, travel_review,
    time_unsure, requested_start_time, requested_end_time, count_mode,
    participating_children, all_services, staffing_model, requested_minutes,
    booking_minutes, minutes_per_child, children_per_artist, recommended_artists,
    coverage_choice, selected_artists, selected_minutes, selected_capacity,
    selected_end_time, review_reason, options_json
) SELECT
    rowid, website_lead_id, policy_version, location_mode, travel_review,
    time_unsure, requested_start_time, requested_end_time, count_mode,
    participating_children, all_services, staffing_model, requested_minutes,
    booking_minutes, minutes_per_child, children_per_artist, recommended_artists,
    coverage_choice, selected_artists, selected_minutes, selected_capacity,
    selected_end_time, review_reason, options_json
FROM website_intake_capacity;
INSERT INTO quote_upgrade_guard SELECT
    (SELECT count(*) FROM website_intake_capacity_next)=(SELECT count(*) FROM website_intake_capacity)
    AND NOT EXISTS (SELECT rowid, *, NULL FROM website_intake_capacity EXCEPT SELECT rowid, * FROM website_intake_capacity_next);
DROP TRIGGER website_intake_project_capacity;
DROP TABLE website_intake_capacity;
ALTER TABLE website_intake_capacity_next RENAME TO website_intake_capacity;
DROP TABLE quote_upgrade_guard;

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
        selected_minutes, selected_capacity, selected_end_time, review_reason, options_json, coverage_choices_json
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
        coalesce(json_extract(plan, '$.reviewReason'), CASE WHEN alternatives IS NOT NULL THEN 'quote_alternatives'
             WHEN choice IS NULL THEN 'coverage_not_selected' END),
        json_extract(plan, '$.options'), alternatives
    FROM (
        SELECT json_extract(NEW.canonical_payload_json, '$.intakeV2.event') AS event,
               json_extract(NEW.canonical_payload_json, '$.intakeV2.projection') AS plan,
               json_extract(NEW.canonical_payload_json, '$.intakeV2.coverageChoice') AS choice,
               json_extract(NEW.canonical_payload_json, '$.intakeV2.coverageChoices') AS alternatives
    )
    LEFT JOIN json_each(plan, '$.options') AS selected ON json_extract(selected.value, '$.id')=choice;
END;
