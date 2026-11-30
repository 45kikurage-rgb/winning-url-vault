// Gradual cleanup of analyses stored before the image keys were stripped
// at intake. Items keep their URL, classification and every judgement
// field; only the two per-item image copies (productImageDataUri and
// imageBase64, together about 7.4GB across the vault at measurement time)
// are removed. The product image itself lives on product_master and is
// not touched. Runs in small chunks from the scheduled handler so the
// backlog drains without a bulk update; once no fat rows remain the
// selection is empty and the call is a cheap no-op.
//
// The LENGTH prefilter keeps the per-minute scan off the JSON parser for
// the overwhelming majority of rows: a stripped analysis is a few hundred
// bytes, while any row still carrying an image copy is tens of KB or more.
const FAT_ANALYSIS_LENGTH = 20000;

export async function cleanupAnalysisImages(env, limit = 100) {
  const rows = await env.DB.prepare(
    `SELECT id FROM items
     WHERE analysis_json IS NOT NULL AND LENGTH(analysis_json) > ${FAT_ANALYSIS_LENGTH}
       AND json_valid(analysis_json)
       AND (json_type(analysis_json, '$.imageBase64') IS NOT NULL
         OR json_type(analysis_json, '$.productImageDataUri') IS NOT NULL)
     LIMIT ?`
  ).bind(limit).all();
  const ids = (rows.results || []).map(row => row.id);
  if (!ids.length) return { cleaned: 0 };
  let cleaned = 0;
  for (let start = 0; start < ids.length; start += 80) {
    const chunk = ids.slice(start, start + 80);
    const result = await env.DB.prepare(
      `UPDATE items SET analysis_json = CASE WHEN json_valid(analysis_json)
         THEN json_remove(analysis_json, '$.productImageDataUri', '$.imageBase64')
         ELSE analysis_json END
       WHERE id IN (${chunk.map(() => "?").join(",")})`
    ).bind(...chunk).run();
    cleaned += Number(result.meta?.changes || 0);
  }
  return { cleaned };
}
