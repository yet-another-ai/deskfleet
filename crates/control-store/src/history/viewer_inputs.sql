-- Match compactConversationSnapshot's actionable inputs, recent context and
-- short text labels. Measure JSONB text in bytes for the 64 KiB wire budget.
(
  SELECT COALESCE(jsonb_agg(
    CASE
      WHEN item->>'state' NOT IN ('delivered', 'withdrawn')
        OR item->>'contentPreview' = 'true' THEN item
      WHEN (pos > total - 4 OR pos = latest)
        AND octet_length((item->'content')::text) <= 65536 THEN item
      WHEN jsonb_array_length(item->'content') = 1
        AND item->'content'->0->>'type' = 'text'
        AND length(item->'content'->0->>'text') <= 120
        AND (item->'content'->0) - 'type' - 'text' = '{}'::jsonb THEN item
      ELSE (item - 'content') || jsonb_build_object(
        'contentPreview', true,
        'content', COALESCE((
          SELECT jsonb_build_array(jsonb_build_object('type', 'text', 'text', left(label, 120)))
          FROM (
            SELECT ordinal, CASE block->>'type'
              WHEN 'text' THEN block->>'text'
              WHEN 'resource' THEN block->'resource'->>'text'
            END AS label
            FROM jsonb_array_elements(item->'content') WITH ORDINALITY AS blocks(block, ordinal)
          ) labels
          WHERE label <> '' ORDER BY ordinal LIMIT 1
        ), '[]'::jsonb))
    END ORDER BY pos
  ), '[]'::jsonb)
  FROM (
    SELECT item, pos, count(*) OVER () AS total,
      max(pos) FILTER (WHERE item->>'state' <> 'withdrawn') OVER () AS latest
    FROM jsonb_array_elements($1) WITH ORDINALITY AS inputs(item, pos)
  ) ordered
)
