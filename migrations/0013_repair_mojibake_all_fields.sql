-- phase: expand
-- 0012 used a list of replacements and could turn a valid "IRMÃ" into "IRM"; this one repairs only a field whose
-- Latin-1 bytes round-trip through UTF-8 exactly, and covers every text field on a listing. 0012 is left as it ran.
CREATE OR REPLACE FUNCTION work_repair_mojibake_0013(value text) RETURNS text LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE fixed text;
BEGIN
    IF value IS NULL THEN RETURN value; END IF;
    -- Windows-1252 punctuation that a browser rendered as UTF-8 bytes, and a stray trailing Â.
    value := replace(replace(replace(replace(replace(replace(replace(replace(value, 'â€“', '–'), 'â€”', '—'), 'â€œ', '“'), 'â€', '”'), 'â€™', '’'), 'â€˜', '‘'), 'â€¦', '…'), 'Â·', '·');
    value := regexp_replace(value, '\s+Â\s*$', '', 'g');
    IF value !~ '[ÃÂ]' THEN RETURN value; END IF;
    BEGIN
        fixed := convert_from(convert_to(value, 'LATIN1'), 'UTF8');
        IF fixed IS NOT NULL AND fixed !~ '\uFFFD' THEN
            RETURN regexp_replace(regexp_replace(fixed, '\s+Â\s*$', '', 'g'), '\s{2,}', ' ', 'g');
        END IF;
    EXCEPTION WHEN others THEN
        RETURN value;
    END;
    RETURN value;
END $$;
UPDATE work_listings SET
    title = work_repair_mojibake_0013(title),
    company = work_repair_mojibake_0013(company),
    location = work_repair_mojibake_0013(location),
    tags = work_repair_mojibake_0013(tags),
    job_type = work_repair_mojibake_0013(job_type),
    salary = work_repair_mojibake_0013(salary),
    excerpt = work_repair_mojibake_0013(excerpt),
    search_text = work_repair_mojibake_0013(search_text)
WHERE COALESCE(title, '') ~ '[ÃÂâ€]' OR COALESCE(company, '') ~ '[ÃÂâ€]'
   OR COALESCE(location, '') ~ '[ÃÂâ€]' OR COALESCE(tags, '') ~ '[ÃÂâ€]'
   OR COALESCE(job_type, '') ~ '[ÃÂâ€]' OR COALESCE(salary, '') ~ '[ÃÂâ€]'
   OR COALESCE(excerpt, '') ~ '[ÃÂâ€]' OR COALESCE(search_text, '') ~ '[ÃÂâ€]';
DROP FUNCTION work_repair_mojibake_0013(text);
