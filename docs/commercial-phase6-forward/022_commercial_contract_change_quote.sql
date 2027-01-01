-- Forward-only candidate after 021. Apply only in the existing isolated PG17 gate.
-- Quote context only: no new table, contract/order/capture write, or provider call.
CREATE FUNCTION public.commercial_customer_contract_change_context(p_org uuid,p_actor uuid)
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
    'unSpecialEligibilityApproved',c.price_version_id='issue-13-un-special-v1',
    'period',cap.application->'period')
  INTO result
  FROM public.commercial_prepaid_accounts a
  JOIN public.commercial_contract_revisions c ON c.organization_id=a.organization_id
  JOIN public.commercial_entitlement_snapshots s ON s.organization_id=c.organization_id AND s.contract_revision=c.revision
  JOIN public.commercial_payment_captures cap ON cap.organization_id=s.organization_id AND cap.order_id=s.source_order_id AND cap.period_id=s.period_id
  JOIN public.commercial_payment_orders o ON o.organization_id=cap.organization_id AND o.order_id=cap.order_id
  JOIN public.send_usage_periods u ON u.organization_id=cap.organization_id AND u.period_id=cap.period_id
  JOIN public.commercial_price_versions v ON v.price_version_id=c.price_version_id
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
    AND (c.price_version_id='issue-13-general-v1' OR
      (c.price_version_id='issue-13-un-special-v1' AND EXISTS(
        SELECT 1 FROM public.commercial_price_eligibility_events e
        WHERE e.organization_id=c.organization_id AND e.channel='un_special'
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
REVOKE ALL ON FUNCTION public.commercial_customer_contract_change_context(uuid,uuid)
 FROM PUBLIC,send_runtime,send_readonly,commercial_staff_readonly,commercial_staff_writer,
 commercial_customer_admin_writer,commercial_payment_writer,commercial_payment_connector,commercial_receipt_writer;
GRANT EXECUTE ON FUNCTION public.commercial_customer_contract_change_context(uuid,uuid) TO send_runtime;
