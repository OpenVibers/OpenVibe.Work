-- phase: expand
-- Superseded by 0013_repair_mojibake_all_fields.sql. The broad word replacements here could damage valid text
-- (for example a real trailing Â) before 0013 could round-trip it, so fresh databases skip the repair and let
-- 0013 do it. Databases that already applied 0012 keep their recorded migration; this file is not re-run there.
SELECT 1;
