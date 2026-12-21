-- Deleting an account (#1725; the owner's decisions on #6, Q6, Q8 and Q9): the person's rows outside row-level security.
--
-- Their Feedback keeps its words, page and time; their Clerk user id and their "contact me" tick are removed, so an
-- Operator reads "deleted account" as its sender. A row with no user id is never counted toward anyone's send limit.
-- 0042's check on user_id still holds for a row that names one.
alter table feedback alter column user_id drop not null;
alter table feedback
  add constraint feedback_unlinked_not_contactable check (user_id is not null or not contact_ok);

-- warden_app may change only those two columns, and only server/src/feedback.ts's unlink does.
grant update (user_id, contact_ok) on feedback to warden_app;

-- Their Total spending row is deleted (Q9): their ledger rows stay in each Team's history, still naming them.
grant delete on person_spending to warden_app;
