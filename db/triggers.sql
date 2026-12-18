CREATE OR REPLACE FUNCTION apply_stock_adjustment_fn() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE current_stock BIGINT; current_cost BIGINT;
BEGIN
  SELECT stock, avg_cost INTO current_stock, current_cost FROM products WHERE id=NEW.product_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'missing_product'; END IF;
  IF current_stock + NEW.qty < 0 THEN RAISE EXCEPTION 'insufficient_stock'; END IF;
  INSERT INTO movements(product_id,qty,reason,created,user_id,cost)
    VALUES(NEW.product_id,NEW.qty,'Adjustment: '||NEW.reason,NEW.created,NEW.user_id,current_cost);
  UPDATE products SET stock=stock+NEW.qty WHERE id=NEW.product_id;
  RETURN NEW;
END;
$$;
CREATE TRIGGER apply_stock_adjustment AFTER INSERT ON stock_adjustments
FOR EACH ROW EXECUTE FUNCTION apply_stock_adjustment_fn();

CREATE OR REPLACE FUNCTION expense_allocation_insert_guard_fn() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE expense_type TEXT; expense_amount BIGINT; allocated BIGINT;
BEGIN
  SELECT business_type, amount INTO expense_type, expense_amount FROM expenses WHERE id=NEW.expense_id;
  IF expense_type IS DISTINCT FROM 'shared' THEN RAISE EXCEPTION 'only_shared_expenses_can_be_allocated'; END IF;
  SELECT COALESCE(SUM(amount),0) INTO allocated FROM expense_business_allocations WHERE expense_id=NEW.expense_id;
  IF NEW.amount + allocated > expense_amount THEN RAISE EXCEPTION 'expense_allocations_exceed_total'; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER expense_allocation_insert_guard BEFORE INSERT ON expense_business_allocations
FOR EACH ROW EXECUTE FUNCTION expense_allocation_insert_guard_fn();

CREATE OR REPLACE FUNCTION expense_allocation_update_guard_fn() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE expense_type TEXT; expense_amount BIGINT; allocated BIGINT;
BEGIN
  SELECT business_type, amount INTO expense_type, expense_amount FROM expenses WHERE id=NEW.expense_id;
  IF expense_type IS DISTINCT FROM 'shared' THEN RAISE EXCEPTION 'only_shared_expenses_can_be_allocated'; END IF;
  SELECT COALESCE(SUM(amount),0) INTO allocated FROM expense_business_allocations
    WHERE expense_id=NEW.expense_id AND business_type!=OLD.business_type;
  IF NEW.amount + allocated > expense_amount THEN RAISE EXCEPTION 'expense_allocations_exceed_total'; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER expense_allocation_update_guard BEFORE UPDATE ON expense_business_allocations
FOR EACH ROW EXECUTE FUNCTION expense_allocation_update_guard_fn();

CREATE OR REPLACE FUNCTION expense_allocation_amount_guard_fn() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE allocated BIGINT;
BEGIN
  IF EXISTS (SELECT 1 FROM expense_business_allocations WHERE expense_id=OLD.id) THEN
    SELECT COALESCE(SUM(amount),0) INTO allocated FROM expense_business_allocations WHERE expense_id=OLD.id;
    IF NEW.business_type!='shared' OR allocated>NEW.amount THEN
      RAISE EXCEPTION 'remove_or_adjust_expense_allocations_first';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER expense_allocation_amount_guard BEFORE UPDATE OF amount,business_type ON expenses
FOR EACH ROW EXECUTE FUNCTION expense_allocation_amount_guard_fn();

CREATE OR REPLACE FUNCTION inventory_timestamp_fn() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.stock IS DISTINCT FROM NEW.stock OR OLD.avg_cost IS DISTINCT FROM NEW.avg_cost
    OR OLD.name IS DISTINCT FROM NEW.name OR OLD.category IS DISTINCT FROM NEW.category
    OR OLD.image_url IS DISTINCT FROM NEW.image_url OR OLD.edition IS DISTINCT FROM NEW.edition
    OR OLD.price IS DISTINCT FROM NEW.price OR OLD.author IS DISTINCT FROM NEW.author
    OR OLD.publisher IS DISTINCT FROM NEW.publisher OR OLD.isbn IS DISTINCT FROM NEW.isbn
    OR OLD.shelf IS DISTINCT FROM NEW.shelf OR OLD.low IS DISTINCT FROM NEW.low
    OR OLD.product_type IS DISTINCT FROM NEW.product_type OR OLD.brand IS DISTINCT FROM NEW.brand
    OR OLD.color IS DISTINCT FROM NEW.color OR OLD.size IS DISTINCT FROM NEW.size THEN
    NEW.updated_day := (now() AT TIME ZONE 'Asia/Dhaka')::date::text;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER inventory_timestamp BEFORE UPDATE OF name,author,publisher,edition,isbn,price,shelf,low,product_type,brand,color,size,category,image_url,stock,avg_cost ON products
FOR EACH ROW EXECUTE FUNCTION inventory_timestamp_fn();

CREATE OR REPLACE FUNCTION money_added_fn() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE bills SET paid=(SELECT COALESCE(SUM(amount),0) FROM money_entries WHERE bill_id=NEW.bill_id AND void=0)
    WHERE id=NEW.bill_id;
  INSERT INTO money_history(entry_id,bill_id,kind,amount,method,day,reference,description,account,sender,receiver,event,account_id,created_by)
    VALUES(NEW.id,NEW.bill_id,NEW.kind,NEW.amount,NEW.method,NEW.day,NEW.reference,NEW.description,NEW.account,NEW.sender,NEW.receiver,'Created',NEW.account_id,NEW.created_by);
  RETURN NEW;
END;
$$;
CREATE TRIGGER money_added AFTER INSERT ON money_entries
FOR EACH ROW EXECUTE FUNCTION money_added_fn();

CREATE OR REPLACE FUNCTION money_changed_fn() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE bills SET paid=(SELECT COALESCE(SUM(amount),0) FROM money_entries WHERE bill_id=NEW.bill_id AND void=0)
    WHERE id=NEW.bill_id;
  INSERT INTO money_history(entry_id,bill_id,kind,amount,method,day,reference,description,account,sender,receiver,event,account_id,created_by)
    VALUES(NEW.id,NEW.bill_id,NEW.kind,NEW.amount,NEW.method,NEW.day,NEW.reference,NEW.description,NEW.account,NEW.sender,NEW.receiver,
      CASE WHEN NEW.void<>0 THEN 'Deleted' ELSE 'Edited' END,NEW.account_id,NEW.created_by);
  RETURN NEW;
END;
$$;
CREATE TRIGGER money_changed AFTER UPDATE ON money_entries
FOR EACH ROW EXECUTE FUNCTION money_changed_fn();

CREATE OR REPLACE FUNCTION money_checkout_fn() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.paid>0 THEN
    INSERT INTO money_entries(bill_id,kind,amount,method,day,reference,description,account,sender,receiver,account_id,created_by)
      VALUES(NEW.id,NEW.kind,NEW.paid,NEW.method,COALESCE(NEW.payment_date,substr(NEW.created,1,10)),NEW.payment_ref,NEW.payment_note,
        COALESCE(NULLIF(NEW.account,''),NEW.method),NEW.sender,NEW.receiver,
        (SELECT id FROM accounts WHERE system_key=COALESCE(NULLIF(NEW.account,''),NEW.method)),NEW.user_id);
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER money_checkout AFTER INSERT ON bills
FOR EACH ROW EXECUTE FUNCTION money_checkout_fn();

CREATE OR REPLACE FUNCTION money_remove_bill_fn() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE money_entries SET void=1 WHERE bill_id=OLD.id AND void=0;
  RETURN OLD;
END;
$$;
CREATE TRIGGER money_remove_bill AFTER DELETE ON bills
FOR EACH ROW EXECUTE FUNCTION money_remove_bill_fn();

CREATE OR REPLACE FUNCTION money_due_guard_fn() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE writes_enabled BIGINT;
BEGIN
  SELECT enabled INTO writes_enabled FROM ledger_write_mode WHERE id=1;
  IF COALESCE(writes_enabled,0)=0 AND
    (NEW.cancelled=1 OR NEW.paid>NEW.total OR
      (NEW.kind IN ('sale','purchase') AND NEW.paid>OLD.paid AND NEW.total-NEW.paid <
        (SELECT COALESCE(SUM(total-paid),0) FROM bills WHERE original_id=NEW.id AND cancelled=0))) THEN
    RAISE EXCEPTION 'Payment exceeds outstanding balance or bill is cancelled';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER money_due_guard AFTER UPDATE OF paid ON bills
FOR EACH ROW EXECUTE FUNCTION money_due_guard_fn();

CREATE OR REPLACE FUNCTION prevent_bill_delete_fn() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Use audited bill cancellation';
END;
$$;
CREATE TRIGGER prevent_bill_delete BEFORE DELETE ON bills
FOR EACH ROW EXECUTE FUNCTION prevent_bill_delete_fn();

CREATE OR REPLACE FUNCTION reject_deleted_retry_fn() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM deleted_bills WHERE request_key=NEW.request_key) THEN
    RAISE EXCEPTION 'This bill was deleted';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER reject_deleted_retry BEFORE INSERT ON bills
FOR EACH ROW EXECUTE FUNCTION reject_deleted_retry_fn();

CREATE OR REPLACE FUNCTION reverse_bill_fn() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM bills WHERE original_id=OLD.id OR (OLD.kind='return' AND original_id=OLD.original_id AND id>OLD.id)) THEN
    RAISE EXCEPTION 'related_returns';
  END IF;

  INSERT INTO bill_replay(product_id,seq,stock,cost)
  SELECT p.id,0,p.stock-(SELECT SUM(qty) FROM movements WHERE product_id=p.id),
    COALESCE((SELECT cost FROM movements WHERE product_id=p.id ORDER BY id LIMIT 1),p.avg_cost)
  FROM products p WHERE p.id IN (SELECT product_id FROM movements WHERE bill_id=OLD.id);

  WITH RECURSIVE
  ordered AS (
    SELECT m.*,row_number() OVER(PARTITION BY m.product_id ORDER BY m.id) seq,
      row_number() OVER(PARTITION BY m.product_id,m.bill_id ORDER BY m.id) item
    FROM movements m JOIN (SELECT product_id AS pid FROM bill_replay WHERE seq=0) p ON p.pid=m.product_id
    WHERE m.bill_id IS DISTINCT FROM OLD.id
  ),
  items AS (
    SELECT l.*,row_number() OVER(PARTITION BY l.product_id,l.bill_id ORDER BY l.id) item
    FROM lines l JOIN bills b ON b.id=l.bill_id WHERE b.kind!='return' OR l.sellable=1
  ),
  events AS (
    SELECT m.*,l.id line_id,CASE WHEN m.reason='purchase' THEN l.price END price
    FROM ordered m LEFT JOIN items l ON l.bill_id=m.bill_id AND l.product_id=m.product_id AND l.item=m.item
  ),
  replay(product_id,seq,stock,cost) AS (
    SELECT product_id,seq,stock,cost FROM bill_replay WHERE seq=0
    UNION ALL
    SELECT e.product_id,e.seq,r.stock+e.qty,
      CASE WHEN e.price IS NOT NULL AND r.stock+e.qty>0
        THEN CAST(round((1.0*r.stock*r.cost+e.qty*e.price)/(r.stock+e.qty)) AS BIGINT)
        ELSE r.cost END
    FROM replay r JOIN events e ON e.product_id=r.product_id AND e.seq=r.seq+1
  )
  INSERT INTO bill_replay(product_id,seq,movement_id,line_id,qty,price,stock,cost)
  SELECT e.product_id,e.seq,e.id,e.line_id,e.qty,e.price,r.stock,r.cost FROM events e JOIN replay r USING(product_id,seq);

  IF EXISTS (SELECT 1 FROM bill_replay WHERE stock<0) THEN RAISE EXCEPTION 'insufficient_historical_stock'; END IF;
  UPDATE products SET (stock,avg_cost)=(SELECT stock,cost FROM bill_replay WHERE product_id=products.id ORDER BY seq DESC LIMIT 1)
    WHERE id IN (SELECT product_id FROM bill_replay);
  UPDATE lines SET cost=(SELECT previous.cost FROM bill_replay current
      JOIN bill_replay previous ON previous.product_id=current.product_id AND previous.seq=current.seq-1
      WHERE current.line_id=lines.id)
    WHERE original_line IS NULL AND id IN (SELECT line_id FROM bill_replay);
  UPDATE lines SET cost=(SELECT original.cost FROM lines original WHERE original.id=lines.original_line)
    WHERE original_line IN (SELECT line_id FROM bill_replay);
  UPDATE movements SET cost=(SELECT line.cost FROM bill_replay replay JOIN lines line ON line.id=replay.line_id WHERE replay.movement_id=movements.id)
    WHERE id IN (SELECT movement_id FROM bill_replay WHERE line_id IS NOT NULL);
  DELETE FROM bill_replay;
  INSERT INTO deleted_bills(id,request_key) VALUES(OLD.id,OLD.request_key);
  DELETE FROM payments WHERE bill_id=OLD.id;
  DELETE FROM movements WHERE bill_id=OLD.id;
  DELETE FROM lines WHERE bill_id=OLD.id;
  RETURN OLD;
END;
$$;
CREATE TRIGGER reverse_bill BEFORE DELETE ON bills
FOR EACH ROW EXECUTE FUNCTION reverse_bill_fn();

CREATE OR REPLACE FUNCTION ledger_revision_fn() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE ledger_revision SET revision=revision+1 WHERE id=1;
  RETURN COALESCE(NEW,OLD);
END;
$$;
DO $$
DECLARE table_name TEXT;
BEGIN
  FOREACH table_name IN ARRAY ARRAY['bills','lines','movements','parties','products'] LOOP
    EXECUTE format('CREATE TRIGGER revision_%s_change AFTER INSERT OR UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION ledger_revision_fn()', table_name, table_name);
  END LOOP;
END;
$$;

CREATE OR REPLACE VIEW partner_income_days AS
SELECT "day",SUM(amount) income FROM (
  SELECT substr(b.created,1,10) AS "day",
    CASE b.kind WHEN 'sale' THEN l.qty*(l.price-l.discount-l.cost)
      WHEN 'return' THEN l.qty*(CASE WHEN l.sellable<>0 THEN l.cost ELSE 0 END-l.price+l.discount)+l.return_discount END amount
  FROM bills b JOIN lines l ON l.bill_id=b.id WHERE b.cancelled=0 AND b.kind IN ('sale','return')
  UNION ALL SELECT substr(created,1,10),delivery-bill_discount FROM bills WHERE kind='sale' AND cancelled=0
  UNION ALL SELECT substr(created,1,10),qty*cost FROM movements WHERE bill_id IS NULL AND reason!='opening'
  UNION ALL SELECT expenses.date,-expenses.amount FROM expenses WHERE category IN ('Rent','Salary','Utilities','Transport','Other','Interest expense','Loss on sale of equipment','Tax')
) income_events GROUP BY "day";
