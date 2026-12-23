-- Checks the portfolio-at-risk figures with made-up loans, then undoes everything (ROLLBACK). Development databases only:
--   docker exec -i xmylo-fineract-db sh -c 'psql -U "$POSTGRES_USER" -d fineract_default' < scripts/reports/par-check.sql
-- Each loan: 300,000 lent 200 days before 30 Nov 2026, six instalments of 50,000 + 5,000 interest, the last paid one chosen
-- so that the first unpaid instalment is 0, 20, 45, 75 or 120 days late.
\set ON_ERROR_STOP on
\set QUIET on
BEGIN;
CREATE TEMP TABLE src AS SELECT * FROM m_loan ORDER BY (loan_status_id = 300) DESC, id LIMIT 1;
CREATE TEMP TABLE made (n int, id bigint, late int) ON COMMIT DROP;
INSERT INTO made VALUES (1, 900001, 0), (2, 900002, 20), (3, 900003, 45), (4, 900004, 75), (5, 900005, 120);
DO $$ DECLARE m record; k int; BEGIN
FOR m IN SELECT * FROM made LOOP
  UPDATE src SET id = m.id, account_no = 'T' || m.id, external_id = NULL, loan_status_id = 300;
  INSERT INTO m_loan SELECT * FROM src;
  INSERT INTO m_loan_transaction (loan_id, office_id, is_reversed, transaction_type_enum, transaction_date, amount, submitted_on_date, created_on_utc, created_by, last_modified_by, last_modified_on_utc, version)
    SELECT m.id, 1, false, 1, DATE '2026-11-30' - 200, 300000, current_date, now(), 1, 1, now(), 0;
  FOR k IN 1..6 LOOP -- instalment 3 is the first unpaid one
    INSERT INTO m_loan_repayment_schedule (loan_id, installment, fromdate, duedate, principal_amount, interest_amount, completed_derived, recalculated_interest_component, created_by, last_modified_by, created_on_utc, last_modified_on_utc)
      VALUES (m.id, k, DATE '2026-01-01', DATE '2026-11-30' - m.late + (k - 3) * 30, 50000, 5000, k < 3, false, 1, 1, now(), now());
    IF k < 3 THEN INSERT INTO m_loan_transaction (loan_id, office_id, is_reversed, transaction_type_enum, transaction_date, amount, principal_portion_derived, interest_portion_derived, submitted_on_date, created_on_utc, created_by, last_modified_by, last_modified_on_utc, version)
      VALUES (m.id, 1, false, 2, DATE '2026-11-30' - m.late + (k - 3) * 30, 55000, 50000, 5000, current_date, now(), 1, 1, now(), 0); END IF;
  END LOOP;
END LOOP; END $$;
DO $$ DECLARE bad text; BEGIN
  WITH want (id, days, status, principal, arrears) AS (VALUES (900001, 0, 'Performing', 200000, 0), (900002, 20, 'Pass And Watch', 200000, 55000), (900003, 45, 'Sub Standard', 200000, 110000), (900004, 75, 'Doubtful', 200000, 165000), (900005, 120, 'Lost', 200000, 220000))
  SELECT string_agg(format('loan %s: %s days, %s, %s, %s', w.id, p.days, p.status, p.principal, p.arrears), '; ') INTO bad FROM want w LEFT JOIN xmylo_loans_as_at('2026-11-30') p ON p.loan_id = w.id
  WHERE (p.days, p.status, p.principal, p.arrears) IS DISTINCT FROM (w.days, w.status, w.principal::numeric, w.arrears::numeric);
  IF bad IS NOT NULL THEN RAISE EXCEPTION 'WRONG: %', bad; END IF;
  RAISE NOTICE 'portfolio at risk figures are right';
END $$;
ROLLBACK;
