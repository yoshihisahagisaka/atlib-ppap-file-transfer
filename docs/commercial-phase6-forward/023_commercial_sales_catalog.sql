-- 023: forward-only channel / pricing catalog. Existing events and version IDs remain immutable.
-- Apply as the existing migration owner; no new runtime role or public grants.
CREATE TABLE commercial_price_plans (
 plan_id text PRIMARY KEY CHECK(plan_id~'^[A-Za-z0-9_.:-]{1,160}$'),
 display_name text NOT NULL CHECK(length(btrim(display_name)) BETWEEN 1 AND 100),
 requires_eligibility boolean NOT NULL,
 approval_reference text NOT NULL CHECK(length(btrim(approval_reference)) BETWEEN 1 AND 160),
 actor_subject text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
 CHECK(plan_id='general' OR requires_eligibility)
);
CREATE TABLE commercial_sales_channels (
 channel_id text PRIMARY KEY CHECK(channel_id~'^[A-Za-z0-9_.:-]{1,160}$'),
 display_name text NOT NULL CHECK(length(btrim(display_name)) BETWEEN 1 AND 100),
 plan_id text NOT NULL REFERENCES commercial_price_plans(plan_id),
 approval_reference text NOT NULL CHECK(length(btrim(approval_reference)) BETWEEN 1 AND 160),
 actor_subject text NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO commercial_price_plans VALUES
 ('general','一般料金',false,'issue-13','migration-023',now()),
 ('un_special','割引料金',true,'issue-13','migration-023',now());
INSERT INTO commercial_sales_channels VALUES
 ('general','一般（直販）','general','issue-13','migration-023',now()),
 ('un_special','国連協','un_special','issue-13','migration-023',now());
ALTER TABLE commercial_price_versions DROP CONSTRAINT commercial_price_versions_channel_check,
 ADD CONSTRAINT commercial_price_versions_plan_fk FOREIGN KEY(channel) REFERENCES commercial_price_plans(plan_id);
ALTER TABLE commercial_price_eligibility_events DROP CONSTRAINT commercial_price_eligibility_events_channel_check,
 ADD CONSTRAINT commercial_eligibility_plan_fk FOREIGN KEY(channel) REFERENCES commercial_price_plans(plan_id);
ALTER TABLE commercial_contract_revisions ADD COLUMN sales_channel_id text REFERENCES commercial_sales_channels(channel_id);
-- Historic NULL means the original pricing class, never the organization's current channel.
CREATE TRIGGER commercial_price_plans_append_only BEFORE UPDATE OR DELETE OR TRUNCATE ON commercial_price_plans
 FOR EACH STATEMENT EXECUTE FUNCTION commercial_history_append_only();
CREATE TRIGGER commercial_sales_channels_append_only BEFORE UPDATE OR DELETE OR TRUNCATE ON commercial_sales_channels
 FOR EACH STATEMENT EXECUTE FUNCTION commercial_history_append_only();
CREATE FUNCTION commercial_catalog_rules_valid(r jsonb) RETURNS boolean LANGUAGE plpgsql IMMUTABLE
 SET search_path=pg_catalog,public AS $$
DECLARE lo numeric; hi numeric; per numeric;
BEGIN
 IF jsonb_typeof(r) IS DISTINCT FROM 'object' THEN RETURN false; END IF;
 IF (SELECT count(*) FROM jsonb_object_keys(r))<>5 OR r->'lowerTierMax' IS DISTINCT FROM '10'::jsonb
   OR r->'quoteFrom' IS DISTINCT FROM '51'::jsonb THEN RETURN false; END IF;
 IF EXISTS(SELECT 1 FROM unnest(ARRAY['lowerBaseYen','upperBaseYen','perSenderYen']) k
  WHERE jsonb_typeof(r->k) IS DISTINCT FROM 'number' OR NOT COALESCE((r->>k)~'^[0-9]{1,7}$',false)) THEN RETURN false; END IF;
 lo:=(r->>'lowerBaseYen')::numeric; hi:=(r->>'upperBaseYen')::numeric; per:=(r->>'perSenderYen')::numeric;
 RETURN hi>=lo AND lo+per>0 AND hi+50*per<=9090909;
END $$;
-- Existing historical rules must be valid before anything is installed.
ALTER TABLE commercial_price_versions ADD CONSTRAINT commercial_price_rules_valid CHECK(commercial_catalog_rules_valid(rules)),
 ADD CONSTRAINT commercial_legacy_price_rules_immutable CHECK(
   (price_version_id<>'issue-13-general-v1' OR (channel='general' AND rules='{"lowerTierMax":10,"lowerBaseYen":1500,"upperBaseYen":3000,"perSenderYen":300,"quoteFrom":51}'::jsonb))
   AND (price_version_id<>'issue-13-un-special-v1' OR (channel='un_special' AND rules='{"lowerTierMax":10,"lowerBaseYen":1200,"upperBaseYen":2500,"perSenderYen":200,"quoteFrom":51}'::jsonb)));
CREATE FUNCTION commercial_staff_register_catalog(p_issuer text,p_subject text,p_command jsonb)
 RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE kind text:=p_command->>'kind'; key text:=p_command->>'id'; display text:=p_command->>'displayName';
 plan text:=p_command->>'planId'; reference text:=p_command->>'approvalReference';
 version_id text:=p_command->>'priceVersionId'; effective date; rules jsonb:=p_command->'rules'; old record;
BEGIN
 IF NOT coalesce(commercial_staff_authorized_for_write(p_issuer,p_subject,'organizations:write'),false)
 OR NOT coalesce(commercial_staff_authorized_for_write(p_issuer,p_subject,'contracts:write'),false) THEN
   RAISE EXCEPTION 'STAFF_ACCESS_DENIED' USING ERRCODE='42501'; END IF;
 IF key IS NULL OR key!~'^[A-Za-z0-9_.:-]{1,160}$' OR display IS NULL OR display<>btrim(display)
 OR length(display) NOT BETWEEN 1 AND 100 OR reference IS NULL OR length(btrim(reference)) NOT BETWEEN 1 AND 160 THEN
   RAISE EXCEPTION 'INVALID_CATALOG' USING ERRCODE='23514'; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('commercial-catalog:'||key,0));
 IF kind='channel' THEN
   SELECT * INTO old FROM commercial_sales_channels WHERE channel_id=key;
   IF FOUND THEN
     IF old.display_name=display AND old.plan_id=plan AND old.approval_reference=reference AND old.actor_subject=p_subject THEN RETURN 'ALREADY_COMMITTED'; END IF;
     RAISE EXCEPTION 'CATALOG_CONFLICT' USING ERRCODE='23514';
   END IF;
   IF NOT EXISTS(SELECT 1 FROM commercial_price_versions WHERE channel=plan) THEN
     RAISE EXCEPTION 'PLAN_NOT_APPROVED' USING ERRCODE='23514'; END IF;
   INSERT INTO commercial_sales_channels(channel_id,display_name,plan_id,approval_reference,actor_subject) VALUES(key,display,plan,reference,p_subject);
 ELSIF kind='plan_version' THEN
   IF version_id IS NULL OR version_id!~'^[A-Za-z0-9_.:-]{1,160}$' OR NOT commercial_catalog_rules_valid(rules)
   OR jsonb_typeof(p_command->'requiresEligibility') IS DISTINCT FROM 'boolean' OR p_command->>'effectiveFrom' IS NULL THEN
     RAISE EXCEPTION 'INVALID_PRICE_RULES' USING ERRCODE='23514'; END IF;
   effective:=(p_command->>'effectiveFrom')::date;
   SELECT * INTO old FROM commercial_price_plans WHERE plan_id=key;
   IF FOUND THEN
     IF old.display_name<>display OR old.requires_eligibility IS DISTINCT FROM (p_command->>'requiresEligibility')::boolean THEN
       RAISE EXCEPTION 'PLAN_IMMUTABLE' USING ERRCODE='23514'; END IF;
   ELSE
     INSERT INTO commercial_price_plans(plan_id,display_name,requires_eligibility,approval_reference,actor_subject)
     VALUES(key,display,(p_command->>'requiresEligibility')::boolean,reference,p_subject);
   END IF;
   SELECT * INTO old FROM commercial_price_versions WHERE price_version_id=version_id;
   IF FOUND THEN
     IF old.channel=key AND old.effective_from=effective AND old.rules=rules AND old.approved_reference=reference THEN RETURN 'ALREADY_COMMITTED'; END IF;
     RAISE EXCEPTION 'VERSION_CONFLICT' USING ERRCODE='23514';
   END IF;
   INSERT INTO commercial_price_versions(price_version_id,channel,currency,tax_treatment,approved_reference,approved_at,effective_from,rules,rules_sha256)
   VALUES(version_id,key,'JPY','tax_exclusive',reference,now(),effective,rules,encode(sha256(convert_to(rules::text,'UTF8')),'hex'));
 ELSE RAISE EXCEPTION 'INVALID_CATALOG_KIND' USING ERRCODE='23514'; END IF;
 INSERT INTO audit_logs(transfer_id,event,actor,detail) VALUES(NULL,'commercial_catalog_registered',p_subject,p_command);
 RETURN 'COMMITTED';
END $$;
REVOKE ALL ON commercial_price_plans,commercial_sales_channels FROM PUBLIC,send_runtime,send_readonly,commercial_staff_readonly,commercial_staff_writer,commercial_customer_admin_writer,commercial_payment_writer,commercial_payment_connector,commercial_receipt_writer;
GRANT SELECT(plan_id,display_name,requires_eligibility) ON commercial_price_plans TO commercial_staff_readonly,commercial_staff_writer,commercial_payment_writer;
GRANT SELECT(channel_id,display_name,plan_id) ON commercial_sales_channels TO commercial_staff_readonly,commercial_staff_writer,commercial_payment_writer;
GRANT SELECT(sales_channel_id) ON commercial_contract_revisions TO commercial_staff_readonly;
REVOKE ALL ON FUNCTION commercial_staff_register_catalog(text,text,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION commercial_staff_register_catalog(text,text,jsonb) TO commercial_staff_writer;
REVOKE ALL ON FUNCTION commercial_catalog_rules_valid(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION commercial_catalog_rules_valid(jsonb) TO commercial_staff_writer,commercial_payment_writer;

CREATE OR REPLACE FUNCTION commercial_monotonic_event_guard() RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE last_date DATE; last_revision INTEGER; price commercial_price_versions%ROWTYPE;
  eligibility commercial_price_eligibility_events%ROWTYPE; plan_limit INTEGER; expected_amount BIGINT; restricted boolean; prior_channel text;
BEGIN
  IF NEW.effective_from < (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Tokyo')::date THEN
    RAISE EXCEPTION 'retroactive commercial event is prohibited' USING ERRCODE='23514';
  END IF;
  IF TG_TABLE_NAME='commercial_price_versions' THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('commercial-price:'||NEW.channel,0));
    SELECT max(effective_from) INTO last_date FROM commercial_price_versions WHERE channel=NEW.channel;
    IF last_date IS NOT NULL AND NEW.effective_from<=last_date THEN RAISE EXCEPTION 'effective date must increase' USING ERRCODE='23514'; END IF;
    RETURN NEW;
  ELSIF TG_TABLE_NAME='commercial_price_eligibility_events' THEN
    IF NOT EXISTS(SELECT 1 FROM commercial_price_plans WHERE plan_id=NEW.channel AND requires_eligibility) THEN RAISE EXCEPTION 'restricted plan required' USING ERRCODE='23514'; END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended('commercial-eligibility:'||NEW.organization_id::text||':'||NEW.channel,0));
    SELECT max(effective_from),max(revision) INTO last_date,last_revision FROM commercial_price_eligibility_events WHERE organization_id=NEW.organization_id AND channel=NEW.channel;
  ELSE
    PERFORM pg_advisory_xact_lock(hashtextextended('commercial-contract:'||NEW.organization_id::text,0));
    PERFORM 1 FROM organizations WHERE id=NEW.organization_id FOR UPDATE;
    SELECT max(effective_from),max(revision) INTO last_date,last_revision FROM commercial_contract_revisions WHERE organization_id=NEW.organization_id;
    IF last_revision IS NOT NULL AND (NEW.event_type IN('changed','ended') OR NEW.revision>1)
       AND NEW.effective_from<>date_trunc('month',NEW.effective_from)::date THEN
      RAISE EXCEPTION 'contract changes and endings must start on a month boundary' USING ERRCODE='23514';
    END IF;
    IF NEW.event_type='ended' AND NEW.sales_channel_id IS NOT NULL THEN RAISE EXCEPTION 'ended revision has no sales channel' USING ERRCODE='23514'; END IF;
    IF NEW.event_type<>'ended' THEN
      SELECT * INTO price FROM commercial_price_versions WHERE price_version_id=NEW.price_version_id FOR SHARE;
      SELECT sender_limit INTO plan_limit FROM plan_versions WHERE plan_id=NEW.technical_plan_id AND version=NEW.technical_plan_version FOR SHARE;
      IF NOT FOUND OR price.price_version_id IS NULL OR price.effective_from>NEW.effective_from
         OR NEW.contracted_sender_seats IS DISTINCT FROM plan_limit OR NEW.contracted_sender_seats>50 THEN
        RAISE EXCEPTION 'contract price or technical plan is not applicable' USING ERRCODE='23514';
      END IF;
      SELECT requires_eligibility INTO restricted FROM commercial_price_plans WHERE plan_id=price.channel;
      IF NOT FOUND THEN RAISE EXCEPTION 'plan not approved' USING ERRCODE='23514'; END IF;
      -- Preserve the preceding channel if a legacy schedule omitted it. Never reattribute history.
      SELECT coalesce(c.sales_channel_id,p.channel) INTO prior_channel FROM commercial_contract_revisions c
       JOIN commercial_price_versions p ON p.price_version_id=c.price_version_id
       WHERE c.organization_id=NEW.organization_id AND c.revision<NEW.revision
         AND NOT EXISTS(SELECT 1 FROM commercial_contract_schedule_cancellations x WHERE x.organization_id=c.organization_id AND x.contract_revision=c.revision)
       ORDER BY c.revision DESC LIMIT 1;
      NEW.sales_channel_id:=coalesce(NEW.sales_channel_id,prior_channel,price.channel);
      IF NOT EXISTS(SELECT 1 FROM commercial_sales_channels WHERE channel_id=NEW.sales_channel_id AND plan_id=price.channel)
       THEN RAISE EXCEPTION 'channel plan mismatch' USING ERRCODE='23514'; END IF;
      expected_amount=(CASE WHEN NEW.contracted_sender_seats<=10 THEN (price.rules->>'lowerBaseYen')::bigint ELSE (price.rules->>'upperBaseYen')::bigint END)+(price.rules->>'perSenderYen')::bigint*NEW.contracted_sender_seats;
      IF restricted THEN
        SELECT * INTO eligibility FROM commercial_price_eligibility_events WHERE organization_id=NEW.organization_id
          AND channel=price.channel AND effective_from<=NEW.effective_from ORDER BY revision DESC LIMIT 1 FOR SHARE;
        IF eligibility.revision IS DISTINCT FROM NEW.eligibility_revision OR eligibility.state IS DISTINCT FROM 'approved' THEN
          RAISE EXCEPTION 'approved pricing eligibility is required' USING ERRCODE='23514'; END IF;
      ELSIF NEW.eligibility_revision IS NOT NULL THEN
        RAISE EXCEPTION 'unexpected eligibility' USING ERRCODE='23514';
      END IF;
      IF NEW.monthly_subtotal_yen IS DISTINCT FROM expected_amount THEN RAISE EXCEPTION 'contract amount mismatch' USING ERRCODE='23514'; END IF;
    END IF;
  END IF;
  IF last_date IS NOT NULL AND (NEW.effective_from<last_date OR (NEW.effective_from=last_date AND NOT EXISTS(
     SELECT 1 FROM commercial_contract_schedule_cancellations x WHERE x.organization_id=NEW.organization_id AND x.contract_revision=last_revision))) THEN
    RAISE EXCEPTION 'effective date must increase unless the prior reservation was cancelled' USING ERRCODE='23514'; END IF;
  IF last_revision IS NULL AND NEW.revision<>1 THEN RAISE EXCEPTION 'first revision must be one' USING ERRCODE='23514'; END IF;
  IF last_revision IS NOT NULL AND NEW.revision<>last_revision+1 THEN RAISE EXCEPTION 'revision must increase by one' USING ERRCODE='23514'; END IF;
  RETURN NEW;
END;
$$;
CREATE OR REPLACE FUNCTION commercial_entitlement_snapshot_guard() RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE c commercial_contract_revisions%ROWTYPE; p commercial_price_versions%ROWTYPE; eligibility commercial_price_eligibility_events%ROWTYPE; approved_policy JSONB;
BEGIN
  SELECT * INTO c FROM commercial_contract_revisions WHERE organization_id=NEW.organization_id AND revision=NEW.contract_revision FOR SHARE;
  SELECT * INTO p FROM commercial_price_versions WHERE price_version_id=NEW.price_version_id FOR SHARE;
  SELECT policy INTO approved_policy FROM commercial_technical_policy_versions WHERE plan_id=NEW.technical_plan_id AND version=NEW.technical_plan_version FOR SHARE;
  IF c.event_type='ended' OR c.price_version_id<>NEW.price_version_id OR c.contracted_sender_seats<>NEW.contracted_sender_seats
     OR c.technical_plan_id<>NEW.technical_plan_id OR c.technical_plan_version<>NEW.technical_plan_version
     OR c.monthly_subtotal_yen IS DISTINCT FROM NEW.monthly_subtotal_yen OR c.effective_from<>NEW.effective_from
     OR p.effective_from>c.effective_from OR approved_policy IS DISTINCT FROM NEW.technical_policy OR EXISTS(SELECT 1 FROM commercial_contract_schedule_cancellations x
       WHERE x.organization_id=c.organization_id AND x.contract_revision=c.revision) THEN
    RAISE EXCEPTION 'snapshot does not match approved contract' USING ERRCODE='23514';
  END IF;
  IF EXISTS(SELECT 1 FROM commercial_price_plans WHERE plan_id=p.channel AND requires_eligibility) THEN
    SELECT * INTO eligibility FROM commercial_price_eligibility_events WHERE organization_id=NEW.organization_id
      AND channel=p.channel AND effective_from<=c.effective_from ORDER BY revision DESC LIMIT 1 FOR SHARE;
    IF eligibility.revision IS DISTINCT FROM c.eligibility_revision OR eligibility.state IS DISTINCT FROM 'approved'
       OR eligibility.approval_reference IS DISTINCT FROM NEW.eligibility_approval_reference
       OR NEW.eligibility_approval_reference IS NULL THEN
      RAISE EXCEPTION 'eligibility is not approved' USING ERRCODE='23514'; END IF;
  ELSIF c.eligibility_revision IS NOT NULL OR NEW.eligibility_approval_reference IS NOT NULL THEN
    RAISE EXCEPTION 'unexpected eligibility reference' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE OR REPLACE FUNCTION commercial_prepaid_revision_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('send-usage:'||NEW.organization_id::text,0));
  IF NOT EXISTS(SELECT 1 FROM commercial_prepaid_accounts WHERE organization_id=NEW.organization_id) THEN RETURN NEW; END IF;
  IF NEW.revision<>1 OR NEW.event_type<>'activated' OR NOT EXISTS(
    SELECT 1 FROM commercial_payment_captures p JOIN commercial_payment_orders o USING(order_id)
    WHERE p.organization_id=NEW.organization_id AND o.organization_id=NEW.organization_id AND p.purpose='initial_contract'
      AND NEW.approval_reference=o.approval_reference
      AND NEW.price_version_id=o.expected_order->>'priceVersionId'
      AND coalesce(NEW.sales_channel_id,(SELECT channel FROM commercial_price_versions WHERE price_version_id=NEW.price_version_id))
       =coalesce(o.expected_order->>'salesChannelId',(SELECT channel FROM commercial_price_versions WHERE price_version_id=NEW.price_version_id))
      AND NEW.contracted_sender_seats=(o.expected_order->>'contractedSenderSeats')::integer
      AND NEW.monthly_subtotal_yen=(o.expected_order->>'subtotalYen')::bigint
      AND NEW.eligibility_revision IS NOT DISTINCT FROM o.eligibility_revision
      AND NEW.technical_plan_id=o.expected_order->'plan'->>'id'
      AND NEW.technical_plan_version=o.expected_order->'plan'->>'version'
      AND NEW.effective_from=(to_timestamp((p.verified_capture->>'capturedAt')::double precision/1000) AT TIME ZONE 'Asia/Tokyo')::date
  ) THEN RAISE EXCEPTION 'prepaid revision requires verified initial capture' USING ERRCODE='23514'; END IF;
  RETURN NEW;
END $$;
CREATE OR REPLACE FUNCTION commercial_signup_claim_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE v record;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('send-usage:'||NEW.organization_id::text,0));
  SELECT w.* INTO v FROM commercial_signup_consents c
    CROSS JOIN LATERAL commercial_signup_view(c.organization_id,c.user_id) w
    WHERE c.organization_id=NEW.organization_id AND c.order_id=NEW.order_id;
  IF NOT FOUND OR NOT v.consented OR v.attempted OR v.committed
     OR v.order_data->>'orderId' IS DISTINCT FROM NEW.order_id
     OR (v.order_data->>'expiresAt')::bigint <= extract(epoch FROM clock_timestamp())*1000 THEN
    -- Duplicate attempts remain fail closed. Service maps exception to HOLD.
    RAISE EXCEPTION 'approved signup consent required' USING ERRCODE='23514';
  END IF;
  -- Joint purchase eligibility must still be the approved latest effective revision.
  IF NOT EXISTS(SELECT 1 FROM commercial_price_versions p JOIN commercial_price_plans m ON m.plan_id=p.channel
    JOIN commercial_sales_channels sc ON sc.plan_id=p.channel AND sc.channel_id=coalesce(v.order_data->>'salesChannelId',p.channel)
    WHERE p.price_version_id=v.order_data->>'priceVersionId' AND p.effective_from<=(clock_timestamp() AT TIME ZONE 'Asia/Tokyo')::date
     AND (v.order_data->'priceRules'=p.rules OR (v.order_data->'priceRules' IS NULL AND p.price_version_id IN ('issue-13-general-v1','issue-13-un-special-v1')))
     AND (v.order_data->'eligibilityRequired'=to_jsonb(m.requires_eligibility) OR (v.order_data->'eligibilityRequired' IS NULL AND p.price_version_id IN ('issue-13-general-v1','issue-13-un-special-v1'))))
    THEN RAISE EXCEPTION 'signup catalog mismatch' USING ERRCODE='23514'; END IF;
  IF EXISTS(SELECT 1 FROM commercial_price_versions p JOIN commercial_price_plans m ON m.plan_id=p.channel WHERE p.price_version_id=v.order_data->>'priceVersionId' AND m.requires_eligibility) AND NOT EXISTS(
    SELECT 1 FROM commercial_payment_orders o JOIN commercial_price_versions p ON p.price_version_id=o.expected_order->>'priceVersionId' JOIN LATERAL(
      SELECT revision,state,approval_reference FROM commercial_price_eligibility_events
       WHERE organization_id=o.organization_id AND channel=p.channel
       AND effective_from<=(clock_timestamp() AT TIME ZONE 'Asia/Tokyo')::date
       ORDER BY effective_from DESC,revision DESC LIMIT 1) e ON true
    WHERE o.order_id=NEW.order_id AND e.state='approved' AND e.revision=o.eligibility_revision AND e.approval_reference=o.eligibility_approval_reference
  ) THEN RAISE EXCEPTION 'signup eligibility changed' USING ERRCODE='23514'; END IF;
  RETURN NEW;
END $$;
CREATE OR REPLACE FUNCTION public.commercial_customer_contract_change_context(p_org uuid,p_actor uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE result jsonb;
  clock_ms bigint:=floor(extract(epoch FROM CURRENT_TIMESTAMP)*1000)::bigint;
  today date:=(CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Tokyo')::date;
BEGIN
  IF NOT EXISTS(SELECT 1 FROM public.organizations o JOIN public.memberships m ON m.organization_id=o.id
    JOIN public.users u ON u.id=m.user_id
    WHERE o.id=p_org AND m.user_id=p_actor AND m.role='admin'
      AND o.status='active' AND m.status='active' AND u.status='active') THEN RETURN NULL; END IF;

  -- Existing prepaid v1 model: one verified initial/renewal capture authorizes the
  -- precisely matching current snapshot and allowance. No inferred provider dates.
  SELECT jsonb_build_object('status','READY','requestedAt',clock_ms,
    'currentSeats',c.contracted_sender_seats,'monthlySubtotalYen',c.monthly_subtotal_yen,
    'priceVersionId',c.price_version_id,'rules',v.rules,
    'eligibilityRequired',mp.requires_eligibility,'unSpecialEligibilityApproved',mp.requires_eligibility,
    'period',cap.application->'period')
  INTO result
  FROM public.commercial_prepaid_accounts a
  JOIN public.commercial_contract_revisions c ON c.organization_id=a.organization_id
  JOIN public.commercial_entitlement_snapshots s ON s.organization_id=c.organization_id AND s.contract_revision=c.revision
  JOIN public.commercial_payment_captures cap ON cap.organization_id=s.organization_id AND cap.order_id=s.source_order_id AND cap.period_id=s.period_id
  JOIN public.commercial_payment_orders o ON o.organization_id=cap.organization_id AND o.order_id=cap.order_id
  JOIN public.send_usage_periods u ON u.organization_id=cap.organization_id AND u.period_id=cap.period_id
  JOIN public.commercial_price_versions v ON v.price_version_id=c.price_version_id
  JOIN public.commercial_price_plans mp ON mp.plan_id=v.channel
  WHERE a.organization_id=p_org AND c.revision=1 AND c.event_type='activated' AND c.effective_from<=today
    AND NOT EXISTS(SELECT 1 FROM public.commercial_contract_revisions x WHERE x.organization_id=c.organization_id AND x.revision>c.revision)
    AND NOT EXISTS(SELECT 1 FROM public.commercial_contract_schedule_cancellations x WHERE x.organization_id=c.organization_id AND x.contract_revision=c.revision)
    AND v.effective_from<=today
    AND cap.provider=a.provider AND cap.environment=a.environment AND cap.merchant_id=a.merchant_id
    AND cap.purpose IN ('initial_contract','renewal') AND cap.application->>'kind'='base'
    AND cap.application->'period'->>'bindingId'=a.binding_id
    AND cap.application->'period'->>'periodId'=cap.period_id
    AND (cap.application->'period'->>'startsAt')::bigint<=clock_ms
    AND (cap.application->'period'->>'endsAt')::bigint>clock_ms
    AND u.allowance=cap.application->'allowance'
    AND u.allowance->'sendingEnabled'='true'::jsonb
    AND s.source_revision=1 AND s.price_version_id=c.price_version_id
    AND s.contracted_sender_seats=c.contracted_sender_seats AND s.monthly_subtotal_yen=c.monthly_subtotal_yen
    AND o.expected_order->>'priceVersionId'=c.price_version_id
    AND (o.expected_order->>'contractRevision')::integer=c.revision
    AND (o.expected_order->>'contractedSenderSeats')::integer=c.contracted_sender_seats
    AND (o.expected_order->>'subtotalYen')::bigint=c.monthly_subtotal_yen
    AND (NOT mp.requires_eligibility OR
      (mp.requires_eligibility AND EXISTS(
        SELECT 1 FROM public.commercial_price_eligibility_events e
        WHERE e.organization_id=c.organization_id AND e.channel=v.channel
          AND e.effective_from<=today AND e.revision=c.eligibility_revision AND e.state='approved'
          AND e.revision=o.eligibility_revision AND e.approval_reference=o.eligibility_approval_reference
          AND NOT EXISTS(SELECT 1 FROM public.commercial_price_eligibility_events x
            WHERE x.organization_id=e.organization_id AND x.channel=e.channel
              AND x.effective_from<=today AND x.revision>e.revision))))
    -- Ambiguous overlapping periods are never guessed.
    AND NOT EXISTS(SELECT 1 FROM public.commercial_payment_captures x
      WHERE x.organization_id=cap.organization_id AND x.order_id<>cap.order_id
        AND x.purpose IN ('initial_contract','renewal')
        AND (x.application->'period'->>'startsAt')::bigint<=clock_ms
        AND (x.application->'period'->>'endsAt')::bigint>clock_ms);
  RETURN coalesce(result,jsonb_build_object('status','UNAVAILABLE'));
END $$;
CREATE OR REPLACE FUNCTION commercial_staff_dashboard(p_issuer TEXT,p_subject TEXT,p_month DATE)
RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE month_start TIMESTAMPTZ; month_end TIMESTAMPTZ;
  result JSONB;
BEGIN
  IF NOT commercial_staff_is_authorized(p_issuer,p_subject,'dashboard:read') THEN
    RAISE EXCEPTION 'STAFF_ACCESS_DENIED' USING ERRCODE='42501';
  END IF;
  IF p_month<>date_trunc('month',p_month)::date
    OR p_month>date_trunc('month',CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Tokyo')::date THEN
    RAISE EXCEPTION 'INVALID_DASHBOARD_MONTH' USING ERRCODE='22023';
  END IF;
  month_start:=(p_month::timestamp AT TIME ZONE 'Asia/Tokyo');
  month_end:=((p_month+INTERVAL '1 month')::timestamp AT TIME ZONE 'Asia/Tokyo');
  WITH contracts AS(
    SELECT DISTINCT ON(cr.organization_id)cr.* FROM commercial_contract_revisions cr
    WHERE cr.effective_from<=LEAST((p_month+INTERVAL '1 month'-INTERVAL '1 day')::date,(CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Tokyo')::date)
      AND NOT EXISTS(SELECT 1 FROM commercial_contract_schedule_cancellations x
        WHERE x.organization_id=cr.organization_id AND x.contract_revision=cr.revision)
    ORDER BY cr.organization_id,cr.effective_from DESC,cr.revision DESC
  ), active AS(SELECT * FROM contracts WHERE event_type<>'ended'),
  statements AS(SELECT s.* FROM commercial_billing_current_versions v JOIN commercial_billing_statements s USING(organization_id,billing_month,statement_version)
    WHERE v.billing_month=p_month AND s.state IN('finalized','corrected')),
  actual AS(SELECT count(*) count,COALESCE(sum(subtotal_yen),0) amount FROM statements),
  completeness AS(SELECT
    (SELECT count(*) FROM active a WHERE NOT EXISTS(SELECT 1 FROM statements s JOIN commercial_billing_statement_lines l
      USING(organization_id,billing_month,statement_version) WHERE s.organization_id=a.organization_id AND l.contract_revision=a.revision)) unfinalized,
    (SELECT count(*) FROM statements s WHERE s.subtotal_yen IS DISTINCT FROM
      (SELECT sum(l.amount_yen) FROM commercial_billing_statement_lines l
        WHERE l.organization_id=s.organization_id AND l.billing_month=s.billing_month AND l.statement_version=s.statement_version)
      OR EXISTS(SELECT 1 FROM commercial_billing_statement_lines l
        LEFT JOIN commercial_contract_revisions cr ON cr.organization_id=l.organization_id AND cr.revision=l.contract_revision
        LEFT JOIN commercial_price_versions pv ON pv.price_version_id=cr.price_version_id
        LEFT JOIN commercial_sales_channels sc ON sc.channel_id=coalesce(cr.sales_channel_id,pv.channel)
        WHERE l.organization_id=s.organization_id AND l.billing_month=s.billing_month AND l.statement_version=s.statement_version AND sc.channel_id IS NULL)) exceptions),
  channels AS(SELECT coalesce(cr.sales_channel_id,pv.channel) channel,sum(l.amount_yen) amount FROM statements s
    JOIN commercial_billing_statement_lines l USING(organization_id,billing_month,statement_version)
    JOIN commercial_contract_revisions cr ON cr.organization_id=l.organization_id AND cr.revision=l.contract_revision
    JOIN commercial_price_versions pv ON pv.price_version_id=cr.price_version_id GROUP BY 1),
  estimate_channels AS(SELECT coalesce(a.sales_channel_id,pv.channel) channel,sum(a.monthly_subtotal_yen) amount,
    count(*) contracts,sum(a.contracted_sender_seats) seats FROM active a
    JOIN commercial_price_versions pv ON pv.price_version_id=a.price_version_id GROUP BY 1),
  captured_rows AS(SELECT coalesce(cr.sales_channel_id,pv.channel) channel,(cap.verified_capture->>'subtotalYen')::bigint amount
    FROM commercial_payment_captures cap JOIN commercial_payment_orders po USING(organization_id,order_id)
    LEFT JOIN commercial_contract_revisions cr ON cr.organization_id=cap.organization_id AND cr.revision=(po.expected_order->>'contractRevision')::integer
    LEFT JOIN commercial_price_versions pv ON pv.price_version_id=cr.price_version_id
    WHERE cap.environment='live' AND to_timestamp((cap.verified_capture->>'capturedAt')::double precision/1000)>=month_start
       AND to_timestamp((cap.verified_capture->>'capturedAt')::double precision/1000)<month_end),
  captured_channels AS(SELECT channel,sum(amount) amount FROM captured_rows GROUP BY channel),
  usage_rows AS(SELECT organization_id,consumed_bytes,reserved_bytes,(allowance->>'baseQuotaBytes')::bigint+extra_bytes applied
    FROM send_usage_periods WHERE period_id=to_char(p_month,'YYYY-MM')),
  usage AS(SELECT COALESCE(sum(consumed_bytes),0) used,COALESCE(sum(reserved_bytes),0) reserved,
    COALESCE(sum(applied),0) applied,count(*) organizations FROM usage_rows),
  usage_coverage AS(SELECT
    (SELECT count(*) FROM active a WHERE NOT EXISTS(SELECT 1 FROM usage_rows u WHERE u.organization_id=a.organization_id)) missing,
    (SELECT count(*) FROM usage_rows u WHERE NOT EXISTS(SELECT 1 FROM active a WHERE a.organization_id=u.organization_id)) extra),
  cost AS(SELECT jsonb_build_object('version',version,'operationId',operation_id,'approvalReference',approval_reference,
    'payload',payload,'totalYen',total_yen::text,'canonicalSha256',canonical_sha256,'createdAt',created_at) snapshot
    FROM commercial_monthly_cost_snapshots WHERE month=p_month ORDER BY version DESC LIMIT 1)
  SELECT jsonb_build_object('activeContracts',(SELECT count(*) FROM active)::text,
    'contractedSenderSeats',(SELECT COALESCE(sum(contracted_sender_seats),0) FROM active)::text,
    'estimatedRevenue',(SELECT COALESCE(sum(monthly_subtotal_yen),0) FROM active)::text,
    'actualCount',(SELECT count FROM actual)::text,'actualRevenue',(SELECT amount FROM actual)::text,
    'unfinalizedContracts',(SELECT unfinalized FROM completeness)::text,'billingExceptions',(SELECT exceptions FROM completeness)::text,
    'actualRevenueGeneral',COALESCE((SELECT amount FROM channels WHERE channel='general'),0)::text,
    'actualRevenueUnSpecial',COALESCE((SELECT amount FROM channels WHERE channel='un_special'),0)::text,
    'estimatedRevenueGeneral',COALESCE((SELECT amount FROM estimate_channels WHERE channel='general'),0)::text,
    'estimatedRevenueUnSpecial',COALESCE((SELECT amount FROM estimate_channels WHERE channel='un_special'),0)::text,
    'revenueByChannel',COALESCE((SELECT jsonb_agg(jsonb_build_object('channelId',sc.channel_id,'channelName',sc.display_name,
      'estimated',coalesce(e.amount,0)::text,
      'captured',CASE WHEN EXISTS(SELECT 1 FROM captured_rows z LEFT JOIN commercial_sales_channels sc2 ON sc2.channel_id=z.channel WHERE sc2.channel_id IS NULL) THEN NULL ELSE coalesce(cp.amount,0)::text END,
      'actual',CASE WHEN (SELECT exceptions FROM completeness)>0 THEN NULL ELSE coalesce(c.amount,0)::text END,
      'activeContracts',coalesce(e.contracts,0)::text,'contractedSenderSeats',coalesce(e.seats,0)::text) ORDER BY sc.channel_id)
      FROM commercial_sales_channels sc LEFT JOIN channels c ON c.channel=sc.channel_id LEFT JOIN estimate_channels e ON e.channel=sc.channel_id LEFT JOIN captured_channels cp ON cp.channel=sc.channel_id),'[]'::jsonb),
    'usedBytes',usage.used::text,'reservedBytes',usage.reserved::text,'appliedCapacityBytes',usage.applied::text,
    'usageOrganizations',usage.organizations::text,
    'usageCoverageStatus',CASE WHEN (SELECT count(*) FROM active)=0 THEN 'not_applicable'
      WHEN usage.organizations=0 THEN 'unknown'
      WHEN (SELECT missing FROM usage_coverage)=0 AND (SELECT extra FROM usage_coverage)=0 THEN 'full' ELSE 'partial' END,
    'fullMonthCapacityBytes',((SELECT COALESCE(sum(contracted_sender_seats),0) FROM active)*5000000000::bigint)::text,
    'activeSenders',CASE WHEN p_month=date_trunc('month',CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Tokyo')::date
      THEN (SELECT count(*) FROM memberships m JOIN organizations o ON o.id=m.organization_id
        JOIN users u ON u.id=m.user_id WHERE o.status='active' AND u.status='active' AND m.status='active' AND m.can_send)::text ELSE NULL END,
    'notifications',(SELECT count(*) FROM transfer_groups g WHERE g.organization_id IS NOT NULL
      AND g.notified_at>=month_start AND g.notified_at<month_end AND EXISTS(SELECT 1 FROM audit_logs accepted
        JOIN audit_logs started ON started.id::text=accepted.detail->>'attemptId' AND started.group_id=g.id
          AND started.event='notification_started' AND started.actor='system'
        WHERE accepted.group_id=g.id AND accepted.event='notification_accepted' AND accepted.actor='system'))::text,
    'costSnapshot',(SELECT snapshot FROM cost)) INTO result FROM usage;
  RETURN result;
END $$;
