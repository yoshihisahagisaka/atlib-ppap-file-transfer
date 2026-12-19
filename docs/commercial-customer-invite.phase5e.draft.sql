-- Phase 5-E invitation candidate, after 5-D. Forward SQL for isolated test only.
-- Explicit tenant-admin invitation is the approval; no atLIB per-user approval.
-- No payment/account/allowance table grants. Existing identity and membership tables remain canonical.
CREATE TABLE public.commercial_customer_invitations (
  invitation_id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  invited_by uuid NOT NULL,
  email text NOT NULL CHECK(length(email) BETWEEN 3 AND 254 AND email=lower(btrim(email)) AND email~'^[^[:space:]@]+@[^[:space:]@]+[.][^[:space:]@]+$'),
  requested_role text NOT NULL CHECK(requested_role IN ('admin','member')),
  requested_sender boolean NOT NULL,
  token_sha256 text NOT NULL UNIQUE CHECK(token_sha256~'^[0-9a-f]{64}$'),
  replaces_id uuid REFERENCES public.commercial_customer_invitations(invitation_id),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL,
  FOREIGN KEY(organization_id,invited_by) REFERENCES public.memberships(organization_id,user_id),
  CHECK(expires_at>created_at AND expires_at<=created_at+interval '168 hours')
);
CREATE INDEX commercial_customer_invitations_org_email ON public.commercial_customer_invitations(organization_id,email,created_at DESC);
CREATE TABLE public.commercial_customer_invitation_ends(
  invitation_id uuid PRIMARY KEY REFERENCES public.commercial_customer_invitations(invitation_id),
  operation_id uuid NOT NULL UNIQUE,
  outcome text NOT NULL CHECK(outcome IN('revoked','replaced','accepted')),
  actor_user_id uuid NOT NULL REFERENCES public.users(id),
  sender_granted boolean,
  ended_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK((outcome='accepted')=(sender_granted IS NOT NULL))
);
DO $$ DECLARE t text; BEGIN
 FOREACH t IN ARRAY ARRAY['commercial_customer_invitations','commercial_customer_invitation_ends'] LOOP
  EXECUTE format('CREATE TRIGGER %I BEFORE UPDATE OR DELETE ON public.%I FOR EACH ROW EXECUTE FUNCTION public.commercial_history_append_only()',t||'_immutable',t);
  EXECUTE format('CREATE TRIGGER %I BEFORE TRUNCATE ON public.%I FOR EACH STATEMENT EXECUTE FUNCTION public.commercial_history_append_only()',t||'_no_truncate',t);
 END LOOP;
END $$;
-- Only a same-company active admin can issue, and the token is never returned.
-- The operation UUID doubles as invitation ID. Repeated operation never sends again.
CREATE FUNCTION public.commercial_customer_invite_issue(p_org uuid,p_actor uuid,p_id uuid,p_email text,p_role text,p_sender boolean,p_hash text,p_previous uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE prior public.commercial_customer_invitations%ROWTYPE; old public.commercial_customer_invitations%ROWTYPE;
  t timestamptz; expiry timestamptz;
BEGIN
 IF p_org IS NULL OR p_actor IS NULL OR p_id IS NULL OR p_id=p_previous OR p_hash IS NULL OR p_hash!~'^[0-9a-f]{64}$'
 THEN RAISE EXCEPTION 'invalid invitation' USING ERRCODE='22023'; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('send-usage:'||p_org::text,0));
 IF NOT public.commercial_customer_admin_authorized_for_write(p_org,p_actor) THEN RETURN NULL; END IF;
 SELECT * INTO prior FROM public.commercial_customer_invitations WHERE invitation_id=p_id;
 IF FOUND THEN
   IF prior.organization_id=p_org AND prior.invited_by=p_actor AND prior.replaces_id IS NOT DISTINCT FROM p_previous
      AND (p_previous IS NOT NULL OR (prior.email=p_email AND prior.requested_role=p_role AND prior.requested_sender=p_sender)) THEN
      RETURN jsonb_build_object('status','ALREADY_CREATED','invitationId',p_id);
   END IF;
   RETURN jsonb_build_object('status','CONFLICT');
 END IF;
 IF p_previous IS NOT NULL THEN
  SELECT * INTO old FROM public.commercial_customer_invitations WHERE invitation_id=p_previous AND organization_id=p_org;
  IF NOT FOUND OR EXISTS(SELECT 1 FROM public.commercial_customer_invitation_ends WHERE invitation_id=p_previous) THEN RETURN jsonb_build_object('status','CONFLICT'); END IF;
  p_email:=old.email; p_role:=old.requested_role; p_sender:=old.requested_sender;
 END IF;
 IF p_email IS NULL OR length(p_email)>254 OR p_email<>lower(btrim(p_email)) OR p_email!~'^[^[:space:]@]+@[^[:space:]@]+[.][^[:space:]@]+$'
    OR p_role IS NULL OR p_role NOT IN('admin','member') OR p_sender IS NULL THEN
    RAISE EXCEPTION 'invalid invitation' USING ERRCODE='22023'; END IF;
 t:=clock_timestamp(); expiry:=t+interval '168 hours';
 -- Do not link an existing identity by email, or reveal another company's membership.
 IF EXISTS(SELECT 1 FROM public.user_identities u JOIN public.memberships m ON m.user_id=u.user_id WHERE m.organization_id=p_org AND lower(u.email)=p_email) THEN RETURN jsonb_build_object('status','CONFLICT'); END IF;
 -- Rate cap bounds email abuse; pending invitations do not consume or reserve a paid seat.
 IF (SELECT count(*) FROM public.commercial_customer_invitations WHERE organization_id=p_org AND created_at>t-interval '24 hours')>=100 THEN
     RETURN jsonb_build_object('status','RATE_LIMIT'); END IF;
 IF EXISTS(SELECT 1 FROM public.commercial_customer_invitations i WHERE i.organization_id=p_org AND i.email=p_email
   AND i.invitation_id IS DISTINCT FROM p_previous AND i.expires_at>t
   AND NOT EXISTS(SELECT 1 FROM public.commercial_customer_invitation_ends e WHERE e.invitation_id=i.invitation_id))
 THEN RETURN jsonb_build_object('status','CONFLICT'); END IF;
 IF p_previous IS NOT NULL THEN
  INSERT INTO public.commercial_customer_invitation_ends(invitation_id,operation_id,outcome,actor_user_id)
    VALUES(p_previous,p_id,'replaced',p_actor);
 END IF;
 INSERT INTO public.commercial_customer_invitations(invitation_id,organization_id,invited_by,email,requested_role,requested_sender,token_sha256,replaces_id,created_at,expires_at)
   VALUES(p_id,p_org,p_actor,p_email,p_role,p_sender,p_hash,p_previous,t,expiry);
 INSERT INTO public.audit_logs(transfer_id,event,actor,detail) VALUES(NULL,'commercial_invitation_issued',p_actor::text,
   jsonb_build_object('organizationId',p_org,'invitationId',p_id,'replacesId',p_previous,'requestedRole',p_role,'requestedSender',p_sender));
 RETURN jsonb_build_object('status','CREATED','invitationId',p_id,'email',p_email,'expiresAt',expiry);
END $$;
CREATE FUNCTION public.commercial_customer_invite_revoke(p_org uuid,p_actor uuid,p_id uuid,p_operation uuid)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE prior public.commercial_customer_invitation_ends%ROWTYPE;
BEGIN
 IF p_org IS NULL OR p_actor IS NULL OR p_id IS NULL OR p_operation IS NULL THEN RETURN 'DENIED'; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('send-usage:'||p_org::text,0));
 IF NOT public.commercial_customer_admin_authorized_for_write(p_org,p_actor) THEN RETURN 'DENIED'; END IF;
 IF NOT EXISTS(SELECT 1 FROM public.commercial_customer_invitations WHERE invitation_id=p_id AND organization_id=p_org) THEN RETURN 'DENIED'; END IF;
 SELECT * INTO prior FROM public.commercial_customer_invitation_ends WHERE invitation_id=p_id OR operation_id=p_operation ORDER BY (invitation_id=p_id) DESC LIMIT 1;
 IF FOUND THEN
   IF prior.invitation_id=p_id AND prior.operation_id=p_operation AND prior.actor_user_id=p_actor AND prior.outcome='revoked' THEN RETURN 'ALREADY_REVOKED'; END IF;
   RETURN 'CONFLICT';
 END IF;
 INSERT INTO public.commercial_customer_invitation_ends(invitation_id,operation_id,outcome,actor_user_id) VALUES(p_id,p_operation,'revoked',p_actor);
 INSERT INTO public.audit_logs(transfer_id,event,actor,detail) VALUES(NULL,'commercial_invitation_revoked',p_actor::text,jsonb_build_object('organizationId',p_org,'invitationId',p_id,'operationId',p_operation));
 RETURN 'REVOKED';
END $$;
CREATE FUNCTION public.commercial_customer_invite_list(p_org uuid,p_actor uuid,p_offset int,p_limit int)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE result jsonb;
BEGIN
 IF p_offset IS NULL OR p_offset<0 OR p_offset>1000000 OR p_limit IS NULL OR p_limit<1 OR p_limit>100 THEN RAISE EXCEPTION 'invalid page' USING ERRCODE='22023'; END IF;
 IF NOT EXISTS(SELECT 1 FROM public.organizations o JOIN public.memberships m ON m.organization_id=o.id AND m.user_id=p_actor
   JOIN public.users u ON u.id=m.user_id WHERE o.id=p_org AND o.status='active' AND m.status='active' AND m.role='admin' AND u.status='active') THEN RETURN NULL; END IF;
 WITH page AS (
  SELECT i.invitation_id,i.email,i.requested_role,i.requested_sender,i.created_at,i.expires_at,e.sender_granted,
   CASE WHEN e.outcome IS NOT NULL THEN e.outcome WHEN i.expires_at<=CURRENT_TIMESTAMP THEN 'expired' ELSE 'pending' END AS state
  FROM public.commercial_customer_invitations i LEFT JOIN public.commercial_customer_invitation_ends e USING(invitation_id)
  WHERE i.organization_id=p_org ORDER BY i.created_at DESC,i.invitation_id DESC LIMIT p_limit+1 OFFSET p_offset
 ), numbered AS (SELECT p.*,row_number() OVER(ORDER BY created_at DESC,invitation_id DESC) AS n FROM page p)
 SELECT jsonb_build_object('invitations',COALESCE(jsonb_agg(jsonb_build_object(
   'invitationId',invitation_id,'email',email,'role',requested_role,'requestedSender',requested_sender,'senderGranted',sender_granted,'createdAt',created_at,'expiresAt',expires_at,'state',state)
   ORDER BY n) FILTER(WHERE n<=p_limit),'[]'::jsonb),'nextOffset',CASE WHEN count(*)>p_limit THEN p_offset+p_limit ELSE NULL END)
 INTO result FROM numbered;
 RETURN result;
END $$;
-- Internal ONLY: verified OIDC callback, never a browser principal/body.
-- Link possession plus freshly verified OIDC identity, exact email spelling after normalization.
-- No JIT/email-only/domain join; no existing identity reassignment or cross-tenant linking.
CREATE FUNCTION public.commercial_customer_invite_accept(p_hash text,p_issuer text,p_subject text,p_email text,p_user uuid,p_operation uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE i public.commercial_customer_invitations%ROWTYPE; grant_sender boolean:=false; msg text;
BEGIN
 IF p_hash IS NULL OR p_hash!~'^[0-9a-f]{64}$' OR p_issuer IS NULL OR
   (p_issuer<>'https://accounts.google.com' AND p_issuer!~'^https://login[.]microsoftonline[.]com/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/v2[.]0$')
   OR p_subject IS NULL OR length(p_subject) NOT BETWEEN 1 AND 160 OR p_email IS NULL OR p_user IS NULL OR p_operation IS NULL THEN RETURN NULL; END IF;
 SELECT * INTO i FROM public.commercial_customer_invitations WHERE token_sha256=p_hash;
 IF NOT FOUND THEN RETURN NULL; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('send-usage:'||i.organization_id::text,0));
 -- Fresh read after the lock (READ COMMITTED call); revoke, resend and acceptance serialize.
 SELECT * INTO i FROM public.commercial_customer_invitations WHERE token_sha256=p_hash;
 IF NOT FOUND OR i.email<>lower(btrim(p_email)) OR i.expires_at<=clock_timestamp()
    OR EXISTS(SELECT 1 FROM public.commercial_customer_invitation_ends WHERE invitation_id=i.invitation_id)
    OR NOT public.commercial_customer_admin_authorized_for_write(i.organization_id,i.invited_by) THEN RETURN NULL; END IF;
 -- Cross-organization concurrent invites for one mailbox serialize, and immutable issuer+subject is unique.
 PERFORM pg_advisory_xact_lock(hashtextextended('send-invite-email:'||i.email,0));
 IF EXISTS(SELECT 1 FROM public.user_identities WHERE (issuer=p_issuer AND subject=p_subject) OR lower(email)=i.email)
    OR EXISTS(SELECT 1 FROM public.users WHERE id=p_user) THEN RETURN NULL; END IF;
 INSERT INTO public.users(id,status) VALUES(p_user,'active');
 INSERT INTO public.user_identities(issuer,subject,user_id,email) VALUES(p_issuer,p_subject,p_user,i.email);
 INSERT INTO public.memberships(organization_id,user_id,role,status,can_send) VALUES(i.organization_id,p_user,i.requested_role,'active',false);
 IF i.requested_sender THEN
  BEGIN
   grant_sender:=public.commercial_customer_set_sender(i.organization_id,i.invited_by,p_user,true);
   IF NOT grant_sender THEN RAISE EXCEPTION 'unexpected sender result'; END IF;
  EXCEPTION WHEN check_violation THEN
   GET STACKED DIAGNOSTICS msg=MESSAGE_TEXT;
   IF msg NOT IN('active allowance not found','sender limit reached') THEN RAISE; END IF;
   -- Joining still succeeds; no extra paid capacity, rights, or charge is created.
   grant_sender:=false;
  END;
 END IF;
 INSERT INTO public.commercial_customer_invitation_ends(invitation_id,operation_id,outcome,actor_user_id,sender_granted)
   VALUES(i.invitation_id,p_operation,'accepted',p_user,grant_sender);
 INSERT INTO public.audit_logs(transfer_id,event,actor,detail) VALUES(NULL,'commercial_invitation_accepted',p_user::text,
   jsonb_build_object('organizationId',i.organization_id,'invitationId',i.invitation_id,'role',i.requested_role,'requestedSender',i.requested_sender,'senderGranted',grant_sender));
 RETURN jsonb_build_object('organizationId',i.organization_id,'userId',p_user,'senderGranted',grant_sender);
END $$;
REVOKE ALL ON public.commercial_customer_invitations,public.commercial_customer_invitation_ends FROM PUBLIC,send_runtime,send_readonly,commercial_customer_admin_writer,commercial_staff_readonly,commercial_staff_writer,commercial_payment_writer,commercial_payment_connector;
REVOKE ALL ON FUNCTION public.commercial_customer_invite_issue(uuid,uuid,uuid,text,text,boolean,text,uuid),
 public.commercial_customer_invite_revoke(uuid,uuid,uuid,uuid),public.commercial_customer_invite_list(uuid,uuid,int,int),
 public.commercial_customer_invite_accept(text,text,text,text,uuid,uuid)
 FROM PUBLIC,send_runtime,send_readonly,commercial_customer_admin_writer,commercial_staff_readonly,commercial_staff_writer,commercial_payment_writer,commercial_payment_connector;
GRANT EXECUTE ON FUNCTION public.commercial_customer_invite_list(uuid,uuid,int,int) TO send_runtime;
GRANT EXECUTE ON FUNCTION public.commercial_customer_invite_issue(uuid,uuid,uuid,text,text,boolean,text,uuid),
 public.commercial_customer_invite_revoke(uuid,uuid,uuid,uuid),public.commercial_customer_invite_accept(text,text,text,text,uuid,uuid) TO commercial_customer_admin_writer;
