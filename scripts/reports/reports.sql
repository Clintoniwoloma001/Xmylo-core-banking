-- Report fixes and Nigerian regulatory reports for the staff console. Safe to run again: ./scripts/xmylo.sh reports
-- (run by "seed" too). Everything is a plain table report, so the console can show it and download it as CSV or Excel.
\set ON_ERROR_STOP on
BEGIN;

-- 1. Fineract ships this one with a space at the end of its name, so every customer page asked for a report that
--    "is not available".
UPDATE stretchy_report SET report_name = 'ClientSummary' WHERE report_name = 'ClientSummary ';
UPDATE m_permission SET code = 'READ_ClientSummary', entity_name = 'ClientSummary' WHERE code = 'READ_ClientSummary ';

-- 2. The dashboard's weekly and monthly charts were written for MySQL.
UPDATE stretchy_report SET report_sql = $r$SELECT COUNT(cl.id) AS count, CAST(EXTRACT(WEEK FROM cl.activation_date) AS INT) AS "Weeks" FROM m_office o JOIN m_client cl ON o.id = cl.office_id WHERE o.hierarchy LIKE concat((SELECT ino.hierarchy FROM m_office ino WHERE ino.id = ${officeId}), '%') AND cl.activation_date BETWEEN (current_date - INTERVAL '12 WEEK') AND current_date GROUP BY 2$r$ WHERE report_name = 'ClientTrendsByWeek';
UPDATE stretchy_report SET report_sql = $r$SELECT COUNT(cl.id) AS count, TRIM(to_char(cl.activation_date, 'Month')) AS "Months" FROM m_office o JOIN m_client cl ON o.id = cl.office_id WHERE o.hierarchy LIKE concat((SELECT ino.hierarchy FROM m_office ino WHERE ino.id = ${officeId}), '%') AND cl.activation_date > (current_date - INTERVAL '12 MONTH') AND cl.activation_date <= current_date GROUP BY 2$r$ WHERE report_name = 'ClientTrendsByMonth';
UPDATE stretchy_report SET report_sql = $r$SELECT COUNT(ln.id) AS lcount, CAST(EXTRACT(WEEK FROM ln.disbursedon_date) AS INT) AS "Weeks" FROM m_office o JOIN m_client cl ON o.id = cl.office_id JOIN m_loan ln ON cl.id = ln.client_id WHERE o.hierarchy LIKE concat((SELECT ino.hierarchy FROM m_office ino WHERE ino.id = ${officeId}), '%') AND ln.disbursedon_date BETWEEN (current_date - INTERVAL '12 WEEK') AND current_date GROUP BY 2$r$ WHERE report_name = 'LoanTrendsByWeek';
UPDATE stretchy_report SET report_sql = $r$SELECT COUNT(ln.id) AS lcount, TRIM(to_char(ln.disbursedon_date, 'Month')) AS "Months" FROM m_office o JOIN m_client cl ON o.id = cl.office_id JOIN m_loan ln ON cl.id = ln.client_id WHERE o.hierarchy LIKE concat((SELECT ino.hierarchy FROM m_office ino WHERE ino.id = ${officeId}), '%') AND ln.disbursedon_date > (current_date - INTERVAL '12 MONTH') AND ln.disbursedon_date <= current_date GROUP BY 2$r$ WHERE report_name = 'LoanTrendsByMonth';

-- 3. Pentaho reports need a separate plugin that is not part of this build, and two table entries are internal
--    lists: hide them rather than offer reports that cannot run. Nothing is deleted.
UPDATE stretchy_report SET use_report = false WHERE report_type = 'Pentaho' OR report_name IN ('ReportCategoryList', 'FullReportList');

-- 4. Nigerian reports. ${officeId} covers the office and its branches; a user sees only their own part of the bank.
CREATE TEMP TABLE new_report (name text, category text, params text, about text, sql text) ON COMMIT DROP;

INSERT INTO new_report VALUES
('CBN Loan Classification and Provisioning', 'Regulatory', 'office',
 'Loans by days past due with the provision each class needs. Rates follow the CBN prudential guideline for microfinance banks; confirm them against the current circular before filing.',
$r$WITH l AS (SELECT ln.id, ln.total_outstanding_derived AS out, COALESCE(current_date - a.overdue_since_date_derived, 0) AS dpd
  FROM m_loan ln JOIN m_client c ON c.id = ln.client_id JOIN m_office o ON o.id = c.office_id LEFT JOIN m_loan_arrears_aging a ON a.loan_id = ln.id
  WHERE ln.loan_status_id = 300 AND o.hierarchy LIKE concat((SELECT hierarchy FROM m_office WHERE id = ${officeId}), '%') AND o.hierarchy LIKE concat('${currentUserHierarchy}', '%')),
 k (n, name, lo, hi, rate) AS (VALUES (1, 'Performing', 0, 0, 1), (2, 'Pass and watch', 1, 30, 5), (3, 'Substandard', 31, 60, 20), (4, 'Doubtful', 61, 90, 50), (5, 'Lost', 91, 1000000, 100))
SELECT k.name AS "Classification", CASE WHEN k.n = 1 THEN 'Up to date' WHEN k.n = 5 THEN 'Over 90' ELSE concat(k.lo, ' to ', k.hi) END AS "Days past due", COUNT(l.id) AS "Loans", COALESCE(SUM(l.out), 0) AS "Outstanding (NGN)", k.rate AS "Provision %", ROUND(COALESCE(SUM(l.out), 0) * k.rate / 100, 2) AS "Provision required (NGN)"
FROM k LEFT JOIN l ON l.dpd BETWEEN k.lo AND k.hi GROUP BY k.n, k.name, k.lo, k.hi, k.rate ORDER BY k.n$r$),

('CBN Deposit Structure', 'Regulatory', 'office',
 'Deposits by size of balance: number of accounts and total, for the monthly return.',
$r$WITH s AS (SELECT sa.id, sa.account_balance_derived AS bal FROM m_savings_account sa JOIN m_client c ON c.id = sa.client_id JOIN m_office o ON o.id = c.office_id
  WHERE sa.status_enum = 300 AND o.hierarchy LIKE concat((SELECT hierarchy FROM m_office WHERE id = ${officeId}), '%') AND o.hierarchy LIKE concat('${currentUserHierarchy}', '%')),
 k (n, name, lo, hi) AS (VALUES (1, 'Up to 50,000', -1000000000000, 50000), (2, '50,001 to 300,000', 50000, 300000), (3, '300,001 to 500,000', 300000, 500000), (4, '500,001 to 5,000,000', 500000, 5000000), (5, 'Over 5,000,000', 5000000, 1000000000000))
SELECT k.name AS "Balance (NGN)", COUNT(s.id) AS "Accounts", COALESCE(SUM(s.bal), 0) AS "Total deposits (NGN)", ROUND(100 * COALESCE(SUM(s.bal), 0) / NULLIF((SELECT SUM(bal) FROM s), 0), 2) AS "% of deposits"
FROM k LEFT JOIN s ON s.bal > k.lo AND s.bal <= k.hi GROUP BY k.n, k.name ORDER BY k.n$r$),

('CBN Assets and Liabilities', 'Regulatory', 'office,end',
 'Every asset, liability and equity account with its balance on a date, plus retained profit, for the monthly return.',
$r$WITH j AS (SELECT a.gl_code, a.name, a.classification_enum AS cls, SUM(CASE WHEN e.type_enum = 2 THEN e.amount ELSE -e.amount END) AS debit
  FROM acc_gl_journal_entry e JOIN acc_gl_account a ON a.id = e.account_id JOIN m_office o ON o.id = e.office_id
  WHERE e.entry_date <= '${endDate}' AND o.hierarchy LIKE concat((SELECT hierarchy FROM m_office WHERE id = ${officeId}), '%') AND o.hierarchy LIKE concat('${currentUserHierarchy}', '%') GROUP BY 1, 2, 3)
SELECT * FROM (SELECT CASE cls WHEN 1 THEN '1 Assets' WHEN 2 THEN '2 Liabilities' ELSE '3 Equity' END AS "Section", gl_code AS "GL code", name AS "Account", CASE WHEN cls = 1 THEN debit ELSE -debit END AS "Balance (NGN)" FROM j WHERE cls IN (1, 2, 3)
UNION ALL SELECT '3 Equity', NULL, 'Profit or loss not yet closed', COALESCE(-SUM(debit), 0) FROM j WHERE cls IN (4, 5)) x ORDER BY 1, 2$r$),

('CBN Loans by Purpose', 'Regulatory', 'office',
 'Active loans by purpose (sector): number, amount lent and outstanding.',
$r$SELECT COALESCE(cv.code_value, 'Not recorded') AS "Purpose", COUNT(*) AS "Loans", SUM(ln.principal_disbursed_derived) AS "Lent (NGN)", SUM(ln.total_outstanding_derived) AS "Outstanding (NGN)"
FROM m_loan ln JOIN m_client c ON c.id = ln.client_id JOIN m_office o ON o.id = c.office_id LEFT JOIN m_code_value cv ON cv.id = ln.loanpurpose_cv_id
WHERE ln.loan_status_id = 300 AND o.hierarchy LIKE concat((SELECT hierarchy FROM m_office WHERE id = ${officeId}), '%') AND o.hierarchy LIKE concat('${currentUserHierarchy}', '%') GROUP BY 1 ORDER BY 4 DESC$r$),

('Large Transactions (CTR candidates)', 'Compliance', 'office,start,end',
 'Deposits and withdrawals of NGN 5 million and above (individuals) or NGN 10 million and above (companies). File the CTR from Compliance > Reports.',
$r$SELECT t.transaction_date AS "Date", c.account_no AS "Customer no.", c.display_name AS "Customer", CASE WHEN c.legal_form_enum = 2 THEN 'Company' ELSE 'Individual' END AS "Type", sa.account_no AS "Account", CASE t.transaction_type_enum WHEN 1 THEN 'Deposit' ELSE 'Withdrawal' END AS "Transaction", t.amount AS "Amount (NGN)", t.id AS "Reference"
FROM m_savings_account_transaction t JOIN m_savings_account sa ON sa.id = t.savings_account_id JOIN m_client c ON c.id = sa.client_id JOIN m_office o ON o.id = c.office_id
WHERE t.is_reversed = false AND t.transaction_type_enum IN (1, 2) AND t.transaction_date BETWEEN '${startDate}' AND '${endDate}' AND t.amount >= CASE WHEN c.legal_form_enum = 2 THEN 10000000 ELSE 5000000 END
AND o.hierarchy LIKE concat((SELECT hierarchy FROM m_office WHERE id = ${officeId}), '%') AND o.hierarchy LIKE concat('${currentUserHierarchy}', '%') ORDER BY 1, 8$r$),

('Customer KYC Status', 'Compliance', 'office',
 'Each active customer: which IDs are on file, screening result, tier and total balance.',
$r$SELECT c.account_no AS "Customer no.", c.display_name AS "Customer", o.name AS "Branch", CASE WHEN bool_or(cv.code_value = 'BVN') THEN 'Yes' ELSE 'No' END AS "BVN", CASE WHEN bool_or(cv.code_value = 'NIN') THEN 'Yes' ELSE 'No' END AS "NIN", CASE WHEN MAX(k.id_document_number) IS NULL THEN 'No' ELSE 'Yes' END AS "ID document", CASE WHEN MAX(k.residential_address) IS NULL THEN 'No' ELSE 'Yes' END AS "Address", COALESCE(MAX(s.kyc_tier), 'Unverified') AS "Tier", COALESCE(MAX(s.result), 'Not screened') AS "Screening",
(SELECT COALESCE(SUM(sa.account_balance_derived), 0) FROM m_savings_account sa WHERE sa.client_id = c.id AND sa.status_enum = 300) AS "Balance (NGN)"
FROM m_client c JOIN m_office o ON o.id = c.office_id LEFT JOIN m_client_identifier i ON i.client_id = c.id AND i.status = 200 LEFT JOIN m_code_value cv ON cv.id = i.document_type_id LEFT JOIN xmylo_kyc_profile k ON k.client_id = c.id LEFT JOIN xmylo_screening s ON s.client_id = c.id
WHERE c.status_enum = 300 AND o.hierarchy LIKE concat((SELECT hierarchy FROM m_office WHERE id = ${officeId}), '%') AND o.hierarchy LIKE concat('${currentUserHierarchy}', '%') GROUP BY c.id, c.account_no, c.display_name, o.name ORDER BY c.account_no$r$),

('Bank Position Summary', 'Management', 'office,start,end',
 'End of day or month at a glance: customers, deposits, withdrawals, fees, loans paid out and repaid, and totals at the close.',
$r$WITH o AS (SELECT id FROM m_office WHERE hierarchy LIKE concat((SELECT hierarchy FROM m_office WHERE id = ${officeId}), '%') AND hierarchy LIKE concat('${currentUserHierarchy}', '%')),
 st AS (SELECT t.transaction_type_enum AS type, t.amount FROM m_savings_account_transaction t JOIN m_savings_account sa ON sa.id = t.savings_account_id JOIN m_client c ON c.id = sa.client_id JOIN o ON o.id = c.office_id
  WHERE t.is_reversed = false AND t.transaction_date BETWEEN '${startDate}' AND '${endDate}'),
 lt AS (SELECT t.transaction_type_enum AS type, t.amount FROM m_loan_transaction t JOIN m_loan ln ON ln.id = t.loan_id JOIN m_client c ON c.id = ln.client_id JOIN o ON o.id = c.office_id
  WHERE t.is_reversed = false AND t.transaction_date BETWEEN '${startDate}' AND '${endDate}'),
 j AS (SELECT e.type_enum AS type, e.amount FROM acc_gl_journal_entry e JOIN o ON o.id = e.office_id WHERE e.entry_date <= '${endDate}')
SELECT x.item AS "Item", x.n AS "Count", x.amount AS "Amount (NGN)" FROM (
SELECT 1 AS place, 'New customers' AS item, COUNT(*) AS n, NULL::numeric AS amount FROM m_client c JOIN o ON o.id = c.office_id WHERE c.activation_date BETWEEN '${startDate}' AND '${endDate}'
UNION ALL SELECT 2, 'Active customers', COUNT(*), NULL FROM m_client c JOIN o ON o.id = c.office_id WHERE c.status_enum = 300
UNION ALL SELECT 3, 'Deposits', COUNT(*), COALESCE(SUM(amount), 0) FROM st WHERE type = 1
UNION ALL SELECT 4, 'Withdrawals', COUNT(*), COALESCE(SUM(amount), 0) FROM st WHERE type = 2
UNION ALL SELECT 5, 'Interest paid to customers', COUNT(*), COALESCE(SUM(amount), 0) FROM st WHERE type = 3
UNION ALL SELECT 6, 'Fees charged', COUNT(*), COALESCE(SUM(amount), 0) FROM st WHERE type IN (4, 5, 7)
UNION ALL SELECT 7, 'Loans paid out', COUNT(*), COALESCE(SUM(amount), 0) FROM lt WHERE type = 1
UNION ALL SELECT 8, 'Loan repayments', COUNT(*), COALESCE(SUM(amount), 0) FROM lt WHERE type = 2
UNION ALL SELECT 9, 'Savings balances now', COUNT(*), COALESCE(SUM(sa.account_balance_derived), 0) FROM m_savings_account sa JOIN m_client c ON c.id = sa.client_id JOIN o ON o.id = c.office_id WHERE sa.status_enum = 300
UNION ALL SELECT 10, 'Loans outstanding now', COUNT(*), COALESCE(SUM(ln.total_outstanding_derived), 0) FROM m_loan ln JOIN m_client c ON c.id = ln.client_id JOIN o ON o.id = c.office_id WHERE ln.loan_status_id = 300
UNION ALL SELECT 11, 'Loans overdue now', COUNT(*), COALESCE(SUM(a.total_overdue_derived), 0) FROM m_loan_arrears_aging a JOIN m_loan ln ON ln.id = a.loan_id JOIN m_client c ON c.id = ln.client_id JOIN o ON o.id = c.office_id WHERE ln.loan_status_id = 300
UNION ALL SELECT 12, 'Ledger debits less credits (must be 0)', COUNT(*), COALESCE(SUM(CASE WHEN type = 2 THEN amount ELSE -amount END), 0) FROM j
UNION ALL SELECT 13, 'Savings on products not posted to the ledger (should be 0)', COUNT(*), COALESCE(SUM(sa.account_balance_derived), 0) FROM m_savings_account sa JOIN m_savings_product p ON p.id = sa.product_id JOIN m_client c ON c.id = sa.client_id JOIN o ON o.id = c.office_id WHERE sa.status_enum = 300 AND p.accounting_type = 1) x ORDER BY x.place$r$),

('Savings Account Balances', 'Savings', 'office',
 'Every open savings account with its balance.',
$r$SELECT sa.account_no AS "Account", c.display_name AS "Customer", o.name AS "Branch", p.name AS "Product", sa.activatedon_date AS "Opened", sa.account_balance_derived AS "Balance (NGN)", (SELECT MAX(t.transaction_date) FROM m_savings_account_transaction t WHERE t.savings_account_id = sa.id AND t.is_reversed = false AND t.transaction_type_enum IN (1, 2)) AS "Last transaction"
FROM m_savings_account sa JOIN m_client c ON c.id = sa.client_id JOIN m_office o ON o.id = c.office_id JOIN m_savings_product p ON p.id = sa.product_id
WHERE sa.status_enum = 300 AND o.hierarchy LIKE concat((SELECT hierarchy FROM m_office WHERE id = ${officeId}), '%') AND o.hierarchy LIKE concat('${currentUserHierarchy}', '%') ORDER BY sa.account_no$r$),

('Savings Transaction Journal', 'Savings', 'office,start,end',
 'Every deposit, withdrawal, fee and interest posting on savings accounts between two dates.',
$r$SELECT t.transaction_date AS "Date", sa.account_no AS "Account", c.display_name AS "Customer", r.enum_value AS "Type", t.amount AS "Amount (NGN)", t.running_balance_derived AS "Balance (NGN)", t.id AS "Reference", CASE WHEN t.is_reversed THEN 'Reversed' ELSE '' END AS "Note"
FROM m_savings_account_transaction t JOIN m_savings_account sa ON sa.id = t.savings_account_id JOIN m_client c ON c.id = sa.client_id JOIN m_office o ON o.id = c.office_id LEFT JOIN r_enum_value r ON r.enum_name = 'savings_transaction_type_enum' AND r.enum_id = t.transaction_type_enum
WHERE t.transaction_date BETWEEN '${startDate}' AND '${endDate}' AND o.hierarchy LIKE concat((SELECT hierarchy FROM m_office WHERE id = ${officeId}), '%') AND o.hierarchy LIKE concat('${currentUserHierarchy}', '%') ORDER BY t.transaction_date, t.id$r$),

('Credit Decisions', 'Loan', 'office',
 'What the credit check recommended for each loan, why, and any override.',
$r$SELECT ln.account_no AS "Loan", c.display_name AS "Customer", ln.principal_amount AS "Amount (NGN)", d.decision AS "Recommendation", d.score AS "Score", d.grade AS "Grade", d.debt_to_income AS "Debt to income %", d.bureau AS "Credit bureau", d.reasons AS "Reasons", d.override_note AS "Override", d.decided_at AS "Decided", rv.enum_value AS "Loan status"
FROM xmylo_credit_decision d JOIN m_loan ln ON ln.id = d.loan_id JOIN m_client c ON c.id = ln.client_id JOIN m_office o ON o.id = c.office_id LEFT JOIN r_enum_value rv ON rv.enum_name = 'loan_status_id' AND rv.enum_id = ln.loan_status_id
WHERE o.hierarchy LIKE concat((SELECT hierarchy FROM m_office WHERE id = ${officeId}), '%') AND o.hierarchy LIKE concat('${currentUserHierarchy}', '%') ORDER BY d.decided_at DESC$r$);

-- Fineract ships these three without their date and branch settings on PostgreSQL, so they could not run at all.
INSERT INTO new_report VALUES
('Trial Balance Table', 'Accounting', 'office,end',
 'Every ledger account with its debit or credit balance at the close of the chosen day. The two totals must be equal.',
$r$WITH b AS (SELECT a.gl_code, a.name, SUM(CASE WHEN e.type_enum = 2 THEN e.amount ELSE -e.amount END) AS net FROM acc_gl_journal_entry e JOIN acc_gl_account a ON a.id = e.account_id
  WHERE e.entry_date <= '${endDate}' AND e.office_id IN (SELECT id FROM m_office WHERE hierarchy LIKE concat((SELECT hierarchy FROM m_office WHERE id = ${officeId}), '%') AND hierarchy LIKE concat('${currentUserHierarchy}', '%')) GROUP BY a.gl_code, a.name)
SELECT x.code AS "Code", x.name AS "Account", x.debit AS "Debit (NGN)", x.credit AS "Credit (NGN)" FROM (
SELECT 1 AS place, gl_code AS code, name, GREATEST(net, 0) AS debit, GREATEST(-net, 0) AS credit FROM b
UNION ALL SELECT 2, '', 'Total', COALESCE(SUM(GREATEST(net, 0)), 0), COALESCE(SUM(GREATEST(-net, 0)), 0) FROM b) x ORDER BY x.place, x.code$r$),
('Income Statement Table', 'Accounting', 'office,start,end',
 'Income and expenses posted between two dates, and the profit or loss.',
$r$WITH b AS (SELECT a.classification_enum AS kind, a.gl_code, a.name, SUM(CASE WHEN (e.type_enum = 1) = (a.classification_enum = 4) THEN e.amount ELSE -e.amount END) AS amount FROM acc_gl_journal_entry e JOIN acc_gl_account a ON a.id = e.account_id
  WHERE a.classification_enum IN (4, 5) AND e.entry_date BETWEEN '${startDate}' AND '${endDate}' AND e.office_id IN (SELECT id FROM m_office WHERE hierarchy LIKE concat((SELECT hierarchy FROM m_office WHERE id = ${officeId}), '%') AND hierarchy LIKE concat('${currentUserHierarchy}', '%')) GROUP BY 1, 2, 3)
SELECT x.section AS "Section", x.code AS "Code", x.name AS "Account", x.amount AS "Amount (NGN)" FROM (
SELECT CASE kind WHEN 4 THEN 1 ELSE 3 END AS place, CASE kind WHEN 4 THEN 'Income' ELSE 'Expenses' END AS section, gl_code AS code, name, amount FROM b
UNION ALL SELECT 2, 'Income', '', 'Total income', COALESCE(SUM(amount), 0) FROM b WHERE kind = 4
UNION ALL SELECT 4, 'Expenses', '', 'Total expenses', COALESCE(SUM(amount), 0) FROM b WHERE kind = 5
UNION ALL SELECT 5, 'Result', '', 'Profit (loss if negative)', COALESCE(SUM(CASE kind WHEN 4 THEN amount ELSE -amount END), 0) FROM b) x ORDER BY x.place, x.code$r$),
('Balance Sheet Table', 'Accounting', 'office,end',
 'Assets, liabilities and equity at the close of the chosen day. Total assets must equal total liabilities and equity.',
$r$WITH b AS (SELECT a.classification_enum AS kind, a.gl_code, a.name, SUM(CASE WHEN e.type_enum = 2 THEN e.amount ELSE -e.amount END) AS net FROM acc_gl_journal_entry e JOIN acc_gl_account a ON a.id = e.account_id
  WHERE e.entry_date <= '${endDate}' AND e.office_id IN (SELECT id FROM m_office WHERE hierarchy LIKE concat((SELECT hierarchy FROM m_office WHERE id = ${officeId}), '%') AND hierarchy LIKE concat('${currentUserHierarchy}', '%')) GROUP BY 1, 2, 3)
SELECT x.section AS "Section", x.code AS "Code", x.name AS "Account", x.amount AS "Amount (NGN)" FROM (
SELECT 1 AS place, 'Assets' AS section, gl_code AS code, name, net AS amount FROM b WHERE kind = 1
UNION ALL SELECT 2, 'Assets', '', 'Total assets', COALESCE(SUM(net), 0) FROM b WHERE kind = 1
UNION ALL SELECT 3, 'Liabilities', gl_code, name, -net FROM b WHERE kind = 2
UNION ALL SELECT 4, 'Liabilities', '', 'Total liabilities', COALESCE(-SUM(net), 0) FROM b WHERE kind = 2
UNION ALL SELECT 5, 'Equity', gl_code, name, -net FROM b WHERE kind = 3
UNION ALL SELECT 6, 'Equity', '', 'Profit not yet closed to equity', COALESCE(-SUM(net), 0) FROM b WHERE kind IN (4, 5)
UNION ALL SELECT 7, 'Total', '', 'Total liabilities and equity', COALESCE(-SUM(net), 0) FROM b WHERE kind <> 1) x ORDER BY x.place, x.code$r$);

-- Read every minute by the integration hub to email customers about their money. Hidden from the report list.
INSERT INTO new_report VALUES
('Xmylo Transaction Alerts', 'Internal', '', 'Used by customer transaction emails.',
$r$SELECT t.id AS "id", c.email_address AS "email", COALESCE(c.firstname, c.display_name) AS "name", sa.account_no AS "account", t.transaction_type_enum AS "type", t.amount AS "amount", t.running_balance_derived AS "balance", pd.receipt_number AS "reference", t.is_reversed AS "reversed"
FROM m_savings_account_transaction t JOIN m_savings_account sa ON sa.id = t.savings_account_id JOIN m_client c ON c.id = sa.client_id LEFT JOIN m_payment_detail pd ON pd.id = t.payment_detail_id
WHERE GREATEST(t.created_on_utc, t.last_modified_on_utc) > now() - make_interval(mins => ${minutes}) AND t.transaction_date >= current_date - 3 AND t.transaction_type_enum IN (1, 2, 3, 4, 5, 7) AND c.email_address <> '' ORDER BY t.id LIMIT 5000$r$),
('Xmylo Repayment Reminders', 'Internal', '', 'Used by loan repayment reminder emails.',
$r$SELECT ln.account_no AS "loan", s.installment AS "installment", s.duedate - current_date AS "days", c.email_address AS "email", COALESCE(c.firstname, c.display_name) AS "name",
 COALESCE(s.principal_amount, 0) + COALESCE(s.interest_amount, 0) + COALESCE(s.fee_charges_amount, 0) + COALESCE(s.penalty_charges_amount, 0) - COALESCE(s.principal_completed_derived, 0) - COALESCE(s.interest_completed_derived, 0) - COALESCE(s.fee_charges_completed_derived, 0) - COALESCE(s.penalty_charges_completed_derived, 0) AS "amount"
FROM m_loan_repayment_schedule s JOIN m_loan ln ON ln.id = s.loan_id JOIN m_client c ON c.id = ln.client_id
WHERE ln.loan_status_id = 300 AND s.completed_derived = false AND s.duedate IN (current_date + 3, current_date, current_date - 1) AND c.email_address <> '' ORDER BY 1, 2$r$);


-- 5. Loan portfolio and portfolio at risk. Every loan's position at the close of ANY day, worked out from the payments
--    and the repayment schedule, so last month's figures are the real ones and not a copy someone kept.
--    Bands: 0 days Performing, 1-30 Pass And Watch, 31-60 Sub Standard, 61-90 Doubtful, over 90 Lost.
CREATE OR REPLACE FUNCTION xmylo_loans_as_at(d date) RETURNS TABLE (loan_id bigint, office_id bigint, officer_id bigint, officer text, customer text, branch text, disbursed_on date, matures_on date, disbursed numeric,
  principal numeric, paid_principal numeric, due_principal numeric, interest_due numeric, paid_interest numeric, due_interest numeric, due_fees numeric, arrears numeric, overdue_since date, days int, status text, restructured boolean) LANGUAGE sql STABLE AS $f$
WITH t AS (SELECT x.loan_id AS id, SUM(CASE WHEN x.transaction_type_enum = 1 THEN x.amount ELSE 0 END) AS lent, MIN(CASE WHEN x.transaction_type_enum = 1 THEN x.transaction_date END) AS first_on,
   SUM(CASE WHEN x.transaction_type_enum <> 1 THEN COALESCE(x.principal_portion_derived, 0) ELSE 0 END) AS p, SUM(CASE WHEN x.transaction_type_enum <> 1 THEN COALESCE(x.interest_portion_derived, 0) ELSE 0 END) AS i,
   SUM(CASE WHEN x.transaction_type_enum <> 1 THEN COALESCE(x.fee_charges_portion_derived, 0) + COALESCE(x.penalty_charges_portion_derived, 0) ELSE 0 END) AS f
  -- money lent, repaid (also at disbursement, refunds, goodwill, down payment), waived or written off; accruals are not payments
  FROM m_loan_transaction x WHERE x.is_reversed = false AND x.transaction_date <= d AND x.transaction_type_enum IN (1, 2, 4, 5, 6, 9, 21, 22, 23, 28) GROUP BY x.loan_id),
 s AS (SELECT r.loan_id AS id, r.duedate, SUM(COALESCE(r.principal_amount, 0)) OVER w AS p, SUM(COALESCE(r.interest_amount, 0)) OVER w AS i, SUM(COALESCE(r.fee_charges_amount, 0) + COALESCE(r.penalty_charges_amount, 0)) OVER w AS f
  FROM m_loan_repayment_schedule r WHERE r.duedate < d WINDOW w AS (PARTITION BY r.loan_id ORDER BY r.duedate, r.installment)),
 q AS (SELECT t.id, MAX(s.p) AS p, MAX(s.i) AS i, MAX(s.f) AS f, MIN(CASE WHEN s.p > t.p + 0.005 OR s.i > t.i + 0.005 OR s.f > t.f + 0.005 THEN s.duedate END) AS since FROM t LEFT JOIN s ON s.id = t.id GROUP BY t.id),
 z AS (SELECT t.id, t.lent, t.first_on, t.p AS paid_p, t.i AS paid_i, t.lent - t.p AS balance, LEAST(t.lent - t.p, GREATEST(COALESCE(q.p, 0) - t.p, 0)) AS due_p, GREATEST(COALESCE(q.i, 0), t.i) AS all_i, GREATEST(COALESCE(q.i, 0) - t.i, 0) AS due_i, GREATEST(COALESCE(q.f, 0) - t.f, 0) AS due_f, q.since
  FROM t JOIN q ON q.id = t.id WHERE t.lent - t.p > 0.005)
SELECT z.id, o.id, st.id, COALESCE(st.display_name, 'Not assigned'), COALESCE(c.display_name, g.display_name), o.name, z.first_on, COALESCE(ln.maturedon_date, ln.expected_maturedon_date), z.lent,
 z.balance, z.paid_p, z.due_p, z.all_i, z.paid_i, z.due_i, z.due_f, z.due_p + z.due_i + z.due_f, z.since, COALESCE(d - z.since, 0),
 CASE WHEN z.since IS NULL THEN 'Performing' WHEN d - z.since <= 30 THEN 'Pass And Watch' WHEN d - z.since <= 60 THEN 'Sub Standard' WHEN d - z.since <= 90 THEN 'Doubtful' ELSE 'Lost' END,
 EXISTS (SELECT 1 FROM m_loan_reschedule_request rr WHERE rr.loan_id = z.id AND rr.status_enum = 200)
FROM z JOIN m_loan ln ON ln.id = z.id LEFT JOIN m_client c ON c.id = ln.client_id LEFT JOIN m_group g ON g.id = ln.group_id JOIN m_office o ON o.id = COALESCE(c.office_id, g.office_id) LEFT JOIN m_staff st ON st.id = ln.loan_officer_id
$f$;

INSERT INTO new_report VALUES
('Portfolio at Risk (Raw)', 'Loan', 'office,end',
 'Every loan with money outstanding at the close of the chosen day: customer, account officer, disbursement, balances, arrears, days overdue, security and guarantors.',
$r$SELECT ROW_NUMBER() OVER (ORDER BY p.branch, p.officer, ln.account_no) AS "S/N",
 ln.account_no AS "Account No.",
 p.officer AS "Account Officer",
 p.customer AS "Customer Name",
 gv.code_value AS "Gender",
 p.branch AS "Branch",
 to_char(p.disbursed_on, 'DD-Mon-YYYY') AS "Disbursement Date",
 to_char(p.matures_on, 'DD-Mon-YYYY') AS "Maturation Date",
 pv.code_value AS "Economic Sector",
 lp.name AS "Product",
 sa.account_no AS "Linked Account No.",
 sa.account_balance_derived AS "Customer Account Bal.",
 p.disbursed AS "Loan Amount",
 p.principal - p.due_principal AS "Principal Bal.",
 p.principal AS "Total Outst. Prin.",
 p.due_principal AS "Past Due Prin.",
 p.due_interest AS "Past Due Interest",
 p.due_fees AS "Unpaid Loan Fees",
 p.principal + p.due_interest + p.due_fees AS "Total Outstanding Amount",
 p.arrears AS "Loan Arrears",
 p.paid_principal AS "Paid Principal",
 p.interest_due AS "Due Interest",
 p.paid_interest AS "Paid Interest",
 p.days AS "Days OverDue",
 p.status AS "Status",
 CASE WHEN p.days <= 30 THEN '12 Months ECL' WHEN p.days <= 90 THEN 'Lifetime ECL Not Credit Impaired' ELSE 'Lifetime ECL Credit Impaired' END AS "Expected Credit Loss Stages",
 CASE WHEN c.legal_form_enum = 2 OR c.id IS NULL THEN 'Other' ELSE 'Individuals' END AS "Lending Model",
 to_char(p.overdue_since, 'DD-Mon-YYYY') AS "Past Due Date",
 to_char((SELECT MAX(s.obligations_met_on_date) FROM m_loan_repayment_schedule s WHERE s.loan_id = ln.id AND s.obligations_met_on_date <= '${endDate}'), 'DD-Mon-YYYY') AS "Last Repayment Date",
 to_char(lastpay.transaction_date, 'DD-Mon-YYYY') AS "Last Payment Date",
 COALESCE(lastpay.amount, 0) AS "Last Payment Amount",
 CASE WHEN ln.number_of_repayments = 1 THEN 'Termly' WHEN ln.repayment_period_frequency_enum = 0 THEN 'Daily' WHEN ln.repayment_period_frequency_enum = 1 THEN 'Weekly' WHEN ln.repayment_period_frequency_enum = 2 AND ln.repay_every = 3 THEN 'Quarterly' WHEN ln.repayment_period_frequency_enum = 2 THEN 'Monthly' ELSE 'Yearly' END AS "Repayment mode",
 to_char((SELECT MIN(s.duedate) FROM m_loan_repayment_schedule s WHERE s.loan_id = ln.id AND s.duedate > '${endDate}'), 'DD-Mon-YYYY') AS "Next repayment Date",
 CASE WHEN length(sa.account_no) = 10 THEN sa.account_no END AS "NUBAN",
 (SELECT MAX(i.document_key) FROM m_client_identifier i JOIN m_code_value v ON v.id = i.document_type_id WHERE i.client_id = c.id AND i.status = 200 AND v.code_value ILIKE 'BVN') AS "BVN",
 COALESCE(o.external_id, o.id::text) AS "Branch Code",
 CASE WHEN par.parent_id IS NULL THEN o.name ELSE par.name END AS "Region",
 NULL::text AS "Ministries, Departments and Agencies",
 col.kind AS "Collateral Type",
 col.value AS "Collateral Value",
 g1.id AS "Guarantor 1",
 g2.id AS "Guarantor 2",
 g1.name AS "Guarantor 1 Name",
 g2.name AS "Guarantor 2 Name",
 g1.phone AS "Guarantor 1 Phone",
 g2.phone AS "Guarantor 2 Phone",
 g1.address AS "Guarantor 1 Address",
 g2.address AS "Guarantor 2 Address",
 NULL::numeric AS "% of Guarantor 1 Exposure",
 NULL::numeric AS "% of Guarantor 2 Exposure",
 NULL::numeric AS "Value of Guarantor 1 Exposure",
 NULL::numeric AS "Value of Guarantor 2 Exposure",
 (SELECT MAX(i.document_key) FROM m_client_identifier i JOIN m_code_value v ON v.id = i.document_type_id WHERE i.client_id = c.id AND i.status = 200 AND v.code_value ILIKE '%tax%') AS "Tax ID No",
 CASE WHEN p.restructured THEN to_char(p.matures_on, 'DD-Mon-YYYY') END AS "Restructured Loan Maturation Date",
 CASE WHEN ln.is_topup THEN to_char(p.matures_on, 'DD-Mon-YYYY') END AS "Refinanced Loan Maturation Date",
 (SELECT MAX(i.document_key) FROM m_client_identifier i JOIN m_code_value v ON v.id = i.document_type_id WHERE i.client_id = c.id AND i.status = 200 AND v.code_value ILIKE 'IPPIS') AS "IPPIS",
 CASE WHEN p.restructured THEN 'True' ELSE 'False' END AS "Is Restructured",
 CASE WHEN ln.is_topup THEN 'True' ELSE 'False' END AS "Is Refinanced",
 c.mobile_no AS "Phone No.",
 concat_ws(', ', k.residential_address, k.city, k.state) AS "Address",
 gr.display_name AS "Group Name",
 NULL::text AS "Association ID",
 NULL::text AS "Association Name",
 p.matures_on - p.disbursed_on AS "Tenure",
 ln.annual_nominal_interest_rate AS "Interest Rate",
 p.due_interest AS "Unpaid Interest"
FROM xmylo_loans_as_at('${endDate}') p JOIN m_loan ln ON ln.id = p.loan_id JOIN m_product_loan lp ON lp.id = ln.product_id JOIN m_office o ON o.id = p.office_id LEFT JOIN m_office par ON par.id = o.parent_id
LEFT JOIN m_client c ON c.id = ln.client_id LEFT JOIN m_group gr ON gr.id = ln.group_id LEFT JOIN xmylo_kyc_profile k ON k.client_id = c.id LEFT JOIN m_code_value gv ON gv.id = c.gender_cv_id LEFT JOIN m_code_value pv ON pv.id = ln.loanpurpose_cv_id
LEFT JOIN LATERAL (SELECT a.linked_savings_account_id AS id FROM m_portfolio_account_associations a WHERE a.loan_account_id = ln.id AND a.is_active ORDER BY a.id LIMIT 1) link ON true
LEFT JOIN m_savings_account sa ON sa.id = COALESCE(link.id, (SELECT MIN(x.id) FROM m_savings_account x WHERE x.client_id = c.id AND x.status_enum = 300 AND x.deposit_type_enum = 100))
LEFT JOIN LATERAL (SELECT x.transaction_date, x.amount FROM m_loan_transaction x WHERE x.loan_id = ln.id AND x.is_reversed = false AND x.transaction_type_enum IN (2, 28) AND x.transaction_date <= '${endDate}' ORDER BY x.transaction_date DESC, x.id DESC LIMIT 1) lastpay ON true
LEFT JOIN LATERAL (SELECT string_agg(DISTINCT v.kind, ', ') AS kind, SUM(v.value) AS value FROM (SELECT cv.code_value AS kind, lc.value FROM m_loan_collateral lc JOIN m_code_value cv ON cv.id = lc.type_cv_id WHERE lc.loan_id = ln.id
  UNION ALL SELECT m.name, l.quantity * m.base_price * COALESCE(m.pct_to_base, 100) / 100 FROM m_loan_collateral_management l JOIN m_client_collateral_management cc ON cc.id = l.client_collateral_id JOIN m_collateral_management m ON m.id = cc.collateral_id WHERE l.loan_id = ln.id AND NOT COALESCE(l.is_released, false)) v) col ON true
LEFT JOIN LATERAL (SELECT gu.id, CASE WHEN gu.type_enum = 1 THEN gc.display_name ELSE concat_ws(' ', gu.firstname, gu.lastname) END AS name, COALESCE(gu.mobile_number, gc.mobile_no) AS phone, concat_ws(', ', gu.address_line_1, gu.address_line_2, gu.city) AS address
  FROM m_guarantor gu LEFT JOIN m_client gc ON gu.type_enum = 1 AND gc.id = gu.entity_id WHERE gu.loan_id = ln.id AND gu.is_active ORDER BY gu.id OFFSET 0 LIMIT 1) g1 ON true
LEFT JOIN LATERAL (SELECT gu.id, CASE WHEN gu.type_enum = 1 THEN gc.display_name ELSE concat_ws(' ', gu.firstname, gu.lastname) END AS name, COALESCE(gu.mobile_number, gc.mobile_no) AS phone, concat_ws(', ', gu.address_line_1, gu.address_line_2, gu.city) AS address
  FROM m_guarantor gu LEFT JOIN m_client gc ON gu.type_enum = 1 AND gc.id = gu.entity_id WHERE gu.loan_id = ln.id AND gu.is_active ORDER BY gu.id OFFSET 1 LIMIT 1) g2 ON true
WHERE o.hierarchy LIKE concat((SELECT hierarchy FROM m_office WHERE id = ${officeId}), '%') AND o.hierarchy LIKE concat('${currentUserHierarchy}', '%') ORDER BY 1$r$),
('Portfolio Monitor (Analysed PAR)', 'Loan', 'office,end',
 'The day''s loan book by area, branch and account officer against the end of last month: growth, portfolio at risk, risk status, disbursements against target, and arrears.',
$r$WITH mine AS (SELECT o.* FROM m_office o WHERE o.hierarchy LIKE concat((SELECT hierarchy FROM m_office WHERE id = ${officeId}), '%') AND o.hierarchy LIKE concat('${currentUserHierarchy}', '%')),
 today AS (SELECT p.* FROM xmylo_loans_as_at('${endDate}') p JOIN mine ON mine.id = p.office_id),
 before AS (SELECT p.* FROM xmylo_loans_as_at((date_trunc('month', CAST('${endDate}' AS date)) - INTERVAL '1 day')::date) p JOIN mine ON mine.id = p.office_id),
 lent AS (SELECT mine.id AS office_id, COALESCE(st.id, 0) AS officer_id, COALESCE(st.display_name, 'Not assigned') AS officer, COUNT(DISTINCT x.loan_id) AS n, SUM(x.amount) AS v FROM m_loan_transaction x JOIN m_loan ln ON ln.id = x.loan_id LEFT JOIN m_client c ON c.id = ln.client_id LEFT JOIN m_group g ON g.id = ln.group_id
   JOIN mine ON mine.id = COALESCE(c.office_id, g.office_id) LEFT JOIN m_staff st ON st.id = ln.loan_officer_id
   WHERE x.is_reversed = false AND x.transaction_type_enum = 1 AND x.transaction_date BETWEEN date_trunc('month', CAST('${endDate}' AS date)) AND '${endDate}' GROUP BY 1, 2, 3),
 u AS (SELECT office_id, COALESCE(officer_id, 0) AS officer_id, officer, 1 AS n0, principal AS v0, 0 AS n1, 0::numeric AS v1, 0::numeric AS par, 0::numeric AS par30, 0 AS late, 0::numeric AS arrears, 0::bigint AS nd, 0::numeric AS vd FROM before
  UNION ALL SELECT office_id, COALESCE(officer_id, 0), officer, 0, 0, 1, principal, CASE WHEN days > 0 THEN principal ELSE 0 END, CASE WHEN days > 30 THEN principal ELSE 0 END, CASE WHEN days > 0 THEN 1 ELSE 0 END, arrears, 0, 0 FROM today
  UNION ALL SELECT office_id, officer_id, officer, 0, 0, 0, 0, 0, 0, 0, 0, n, v FROM lent),
 g AS (SELECT a.hierarchy AS place, 0 AS sub, a.id AS office_id, NULL::bigint AS officer_id, CASE WHEN a.parent_id IS NULL THEN 'Bank' WHEN EXISTS (SELECT 1 FROM m_office k WHERE k.parent_id = a.id) THEN 'Area' ELSE 'Branch' END AS level, a.name, SUM(n0) AS n0, SUM(v0) AS v0, SUM(n1) AS n1, SUM(v1) AS v1, SUM(par) AS par, SUM(par30) AS par30, SUM(late) AS late, SUM(arrears) AS arrears, SUM(nd) AS nd, SUM(vd) AS vd
   FROM mine a JOIN mine b ON b.hierarchy LIKE concat(a.hierarchy, '%') JOIN u ON u.office_id = b.id GROUP BY a.id, a.hierarchy, a.parent_id, a.name
  UNION ALL SELECT a.hierarchy, 1, a.id, u.officer_id, 'Officer', u.officer, SUM(n0), SUM(v0), SUM(n1), SUM(v1), SUM(par), SUM(par30), SUM(late), SUM(arrears), SUM(nd), SUM(vd) FROM mine a JOIN u ON u.office_id = a.id GROUP BY a.id, a.hierarchy, u.officer_id, u.officer),
 r AS (SELECT g.*, ROUND(100 * par / NULLIF(v1, 0), 2) AS pct, ROUND(100 * par30 / NULLIF(v1, 0), 2) AS pct30, tg.n AS tn, tg.v AS tv FROM g LEFT JOIN LATERAL (SELECT SUM(x.monthly_loans) AS n, SUM(x.monthly_value) AS v FROM mine a JOIN mine b ON b.hierarchy LIKE concat(a.hierarchy, '%') JOIN xmylo_disbursement_target x ON x.office_id = b.id WHERE a.id = g.office_id AND g.sub = 0) tg ON true)
SELECT level AS "Level", name AS "Branch / officer", n0 AS "Last month number", v0 AS "Last month value (NGN)", n1 AS "Today number", v1 AS "Today value (NGN)", n1 - n0 AS "Growth number", v1 - v0 AS "Growth value (NGN)", COALESCE(pct, 0) AS "PAR %",
 CASE WHEN ROUND(COALESCE(pct, 0), 1) > 8 THEN 1 WHEN ROUND(COALESCE(pct, 0), 1) >= 5 THEN 2 ELSE 3 END AS "Flag", CASE WHEN ROUND(COALESCE(pct, 0), 1) > 8 THEN 'Stop & Recover' WHEN ROUND(COALESCE(pct, 0), 1) >= 5 THEN 'Watch List' ELSE 'Continue Lending' END AS "Risk status",
 nd AS "Disbursed number", vd AS "Disbursed value (NGN)", tn AS "Target number", tv AS "Target value (NGN)", ROUND(100 * vd / NULLIF(tv, 0), 1) AS "Achieved %",
 ROUND(100 * vd / NULLIF(tv, 0) * EXTRACT(DAY FROM date_trunc('month', CAST('${endDate}' AS date)) + INTERVAL '1 month - 1 day') / EXTRACT(DAY FROM CAST('${endDate}' AS date)), 1) AS "Run rate %",
 late AS "In arrears number", arrears AS "Loan arrears (NGN)", COALESCE(pct30, 0) AS "PAR 30 days + %", par AS "Principal at risk (NGN)", par30 AS "Principal at risk 30 days + (NGN)", officer_id AS "Officer ID"
FROM r ORDER BY place, sub, "Branch / officer"$r$);

-- 6. The figures on the staff console's Dashboard. Hidden from the report list.
INSERT INTO new_report VALUES
('Xmylo Dashboard Totals', 'Internal', 'office', 'Used by the staff console dashboard: position today.',
$r$WITH c AS (SELECT c.* FROM m_client c JOIN m_office o ON o.id = c.office_id WHERE o.hierarchy LIKE concat((SELECT hierarchy FROM m_office WHERE id = ${officeId}), '%') AND o.hierarchy LIKE concat('${currentUserHierarchy}', '%')), l AS (SELECT ln.*, c.gender_cv_id FROM m_loan ln JOIN c ON c.id = ln.client_id)
SELECT (SELECT COUNT(*) FROM c WHERE status_enum = 300) AS "clients", (SELECT COUNT(*) FROM l WHERE loan_status_id = 300) AS "loans",
 (SELECT COALESCE(SUM(sa.account_balance_derived), 0) FROM m_savings_account sa JOIN c ON c.id = sa.client_id WHERE sa.status_enum = 300) AS "savings",
 (SELECT COUNT(DISTINCT l.client_id) FROM l JOIN m_code_value g ON g.id = l.gender_cv_id WHERE l.loan_status_id = 300 AND lower(g.code_value) = 'female') AS "women",
 (SELECT COUNT(*) FROM c WHERE status_enum = 300 AND EXTRACT(YEAR FROM age(current_date, date_of_birth)) BETWEEN 18 AND 35) AS "youth",
 (SELECT ROUND(COALESCE(AVG(principal_disbursed_derived), 0), 2) FROM l WHERE loan_status_id = 300) AS "average_loan",
 (SELECT COALESCE(SUM(approved_principal), 0) FROM l WHERE loan_status_id = 200) AS "to_disburse"$r$),

('Xmylo Dashboard Trends', 'Internal', 'office', 'Used by the staff console dashboard: new business and balances by day, week, month and year.',
$r$WITH c AS (SELECT c.id, c.activation_date, c.status_enum FROM m_client c JOIN m_office o ON o.id = c.office_id WHERE o.hierarchy LIKE concat((SELECT hierarchy FROM m_office WHERE id = ${officeId}), '%') AND o.hierarchy LIKE concat('${currentUserHierarchy}', '%')),
 b AS (SELECT k.scale, k.n, CAST(date_trunc(k.scale, current_date) - k.n * k.step AS date) AS starts, CAST(date_trunc(k.scale, current_date) - (k.n - 1) * k.step AS date) AS ends
  FROM (SELECT 'day' AS scale, INTERVAL '1 day' AS step, generate_series(0, 11) AS n UNION ALL SELECT 'week', INTERVAL '7 day', generate_series(0, 11) UNION ALL SELECT 'month', INTERVAL '1 month', generate_series(0, 11) UNION ALL SELECT 'year', INTERVAL '1 year', generate_series(0, 4)) k),
 e AS (SELECT on_day, SUM(clients) AS clients, SUM(loans) AS loans, SUM(lent) AS lent, SUM(due) AS due, SUM(collected) AS collected, SUM(savings) AS savings, SUM(portfolio) AS portfolio FROM (
  SELECT activation_date AS on_day, 1 AS clients, 0 AS loans, 0 AS lent, 0 AS due, 0 AS collected, 0 AS savings, 0 AS portfolio FROM c WHERE activation_date IS NOT NULL
  UNION ALL SELECT ln.disbursedon_date, 0, 1, 0, 0, 0, 0, 0 FROM m_loan ln JOIN c ON c.id = ln.client_id WHERE ln.disbursedon_date IS NOT NULL
  UNION ALL SELECT t.transaction_date, 0, 0, CASE WHEN t.transaction_type_enum = 1 THEN t.amount ELSE 0 END, 0, CASE WHEN t.transaction_type_enum IN (2, 5, 28) THEN t.amount ELSE 0 END, 0, CASE WHEN t.transaction_type_enum = 1 THEN t.amount ELSE -COALESCE(t.principal_portion_derived, 0) END
   FROM m_loan_transaction t JOIN m_loan ln ON ln.id = t.loan_id JOIN c ON c.id = ln.client_id WHERE t.is_reversed = false AND t.transaction_type_enum IN (1, 2, 4, 5, 6, 9, 21, 22, 23, 28)
  UNION ALL SELECT s.duedate, 0, 0, 0, COALESCE(s.principal_amount, 0) + COALESCE(s.interest_amount, 0) + COALESCE(s.fee_charges_amount, 0) + COALESCE(s.penalty_charges_amount, 0), 0, 0, 0
   FROM m_loan_repayment_schedule s JOIN m_loan ln ON ln.id = s.loan_id JOIN c ON c.id = ln.client_id WHERE ln.loan_status_id IN (300, 600, 601, 700) AND s.duedate <= current_date
  UNION ALL SELECT t.transaction_date, 0, 0, 0, 0, 0, CASE WHEN t.transaction_type_enum IN (1, 3, 8) THEN t.amount ELSE -t.amount END, 0
   FROM m_savings_account_transaction t JOIN m_savings_account sa ON sa.id = t.savings_account_id JOIN c ON c.id = sa.client_id WHERE t.is_reversed = false AND t.transaction_type_enum IN (1, 2, 3, 4, 5, 7, 8, 17, 18, 19)) x GROUP BY on_day)
SELECT b.scale AS "scale", to_char(b.starts, 'YYYY-MM-DD') AS "starts", COALESCE(SUM(e.clients) FILTER (WHERE e.on_day >= b.starts), 0) AS "clients", COALESCE(SUM(e.loans) FILTER (WHERE e.on_day >= b.starts), 0) AS "loans", COALESCE(SUM(e.lent) FILTER (WHERE e.on_day >= b.starts), 0) AS "disbursed",
 COALESCE(SUM(e.due) FILTER (WHERE e.on_day >= b.starts), 0) AS "due", COALESCE(SUM(e.collected) FILTER (WHERE e.on_day >= b.starts), 0) AS "collected", COALESCE(SUM(e.savings), 0) AS "savings", COALESCE(SUM(e.portfolio), 0) AS "portfolio"
FROM b LEFT JOIN e ON e.on_day < b.ends GROUP BY b.scale, b.n, b.starts ORDER BY b.scale, b.starts$r$),

('Xmylo Dashboard Breakdown', 'Internal', 'office', 'Used by the staff console dashboard: loans by product, and balances by branch.',
$r$WITH l AS (SELECT o.id AS office_id, p.name AS product, ln.principal_outstanding_derived AS owed FROM m_loan ln JOIN m_client c ON c.id = ln.client_id JOIN m_office o ON o.id = c.office_id JOIN m_product_loan p ON p.id = ln.product_id WHERE ln.loan_status_id = 300 AND o.hierarchy LIKE concat((SELECT hierarchy FROM m_office WHERE id = ${officeId}), '%') AND o.hierarchy LIKE concat('${currentUserHierarchy}', '%'))
SELECT 'product' AS "kind", product AS "name", SUM(owed) AS "loans", 0 AS "savings" FROM l GROUP BY product
UNION ALL SELECT 'branch', o.name, COALESCE((SELECT SUM(owed) FROM l WHERE l.office_id = o.id), 0), COALESCE((SELECT SUM(sa.account_balance_derived) FROM m_savings_account sa JOIN m_client c ON c.id = sa.client_id WHERE c.office_id = o.id AND sa.status_enum = 300), 0) FROM m_office o WHERE o.hierarchy LIKE concat((SELECT hierarchy FROM m_office WHERE id = ${officeId}), '%') AND o.hierarchy LIKE concat('${currentUserHierarchy}', '%')
ORDER BY 1, 3 DESC, 2$r$);

UPDATE stretchy_report r SET report_sql = n.sql, description = n.about, report_category = n.category, use_report = (n.category <> 'Internal') FROM new_report n WHERE r.report_name = n.name;
INSERT INTO stretchy_report (report_name, report_type, report_category, report_sql, description, core_report, use_report, self_service_user_report)
SELECT n.name, 'Table', n.category, n.sql, n.about, false, n.category <> 'Internal', false FROM new_report n WHERE NOT EXISTS (SELECT 1 FROM stretchy_report r WHERE r.report_name = n.name);
INSERT INTO m_permission (grouping, code, entity_name, action_name, can_maker_checker)
SELECT 'report', 'READ_' || n.name, n.name, 'READ', false FROM new_report n WHERE NOT EXISTS (SELECT 1 FROM m_permission p WHERE p.code = 'READ_' || n.name);
DELETE FROM stretchy_report_parameter rp USING stretchy_report r, new_report n WHERE rp.report_id = r.id AND r.report_name = n.name;
INSERT INTO stretchy_report_parameter (report_id, parameter_id, report_parameter_name)
SELECT r.id, p.id, NULL FROM new_report n JOIN stretchy_report r ON r.report_name = n.name
JOIN (VALUES ('office', 'OfficeIdSelectOne', 3), ('start', 'startDateSelect', 1), ('end', 'endDateSelect', 2)) m (key, parameter, place) ON m.key = ANY (string_to_array(n.params, ','))
JOIN stretchy_parameter p ON p.parameter_name = m.parameter ORDER BY r.id, m.place;
COMMIT;
