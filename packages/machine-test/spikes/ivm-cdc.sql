CREATE EXTENSION pg_ivm VERSION '1.13';
CREATE TABLE payment (id text PRIMARY KEY, order_id text NOT NULL, status text NOT NULL);
CREATE INDEX payment_by_order ON payment(order_id, status, id);
SELECT pgivm.create_immv('duplicate_capture', $query$
  SELECT a.order_id, a.id AS left_id, b.id AS right_id
  FROM payment a JOIN payment b ON a.order_id = b.order_id
  WHERE a.id < b.id AND a.status = 'captured' AND b.status = 'captured'
$query$);
ALTER TABLE duplicate_capture REPLICA IDENTITY FULL;
INSERT INTO payment VALUES ('a', 'order-1', 'captured'), ('b', 'order-1', 'pending');
