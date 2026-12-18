CREATE UNIQUE INDEX expenses_request_key ON expenses(request_key);
CREATE INDEX idx_expense_allocations_business ON expense_business_allocations(business_type,expense_id);
CREATE INDEX idx_expenses_business_date ON expenses(business_type,date);
CREATE UNIQUE INDEX inventory_creation_key ON products(creation_key);
CREATE INDEX inventory_movements_product ON movements(product_id);
CREATE INDEX money_entries_account_day ON money_entries(account_id,day,id);
CREATE UNIQUE INDEX money_transaction_id ON money_entries(account,lower(trim(reference))) WHERE method!='cash' AND trim(reference)!='' AND void=0;
CREATE INDEX partner_capital_day ON partner_capital(day);
CREATE UNIQUE INDEX accounts_name_case_insensitive ON accounts(lower(name));
