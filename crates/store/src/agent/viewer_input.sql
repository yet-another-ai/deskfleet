-- Match compactConversationSnapshot and the central viewer. The recent
-- context allowance is measured in bytes, before crossing the native bridge.
(
  SELECT CASE
    WHEN json_extract(item, '$.state') NOT IN ('delivered', 'withdrawn') THEN item
    WHEN recent AND length(CAST(json_extract(item, '$.content') AS BLOB)) <= 65536 THEN item
    WHEN json_array_length(item, '$.content') = 1
      AND json_extract(item, '$.content[0].type') = 'text'
      AND length(json_extract(item, '$.content[0].text')) <= 120
      AND length(CAST(json_extract(item, '$.content[0].text') AS BLOB)) <= 480
      AND (SELECT count(*) FROM json_each(item, '$.content[0]')) = 2
      THEN item
    ELSE json_set(item, '$.contentPreview', json('true'), '$.content', json(COALESCE((
      SELECT json_array(json_object('type', 'text', 'text', substr(label, 1, 120)))
      FROM (
        SELECT CASE json_extract(block.value, '$.type')
          WHEN 'text' THEN json_extract(block.value, '$.text')
          WHEN 'resource' THEN json_extract(block.value, '$.resource.text')
        END AS label
        FROM json_each(item, '$.content') AS block
        WHERE block.type = 'object'
      )
      WHERE label <> '' LIMIT 1
    ), '[]')))
  END FROM (SELECT ? AS item, ? AS recent)
)
