-- One shared reference catalog per household deployment. Private diary tables
-- are untouched. Neither user identities nor meal data are copied into it.
CREATE TABLE household_foods (
  seq INTEGER PRIMARY KEY,
  id TEXT NOT NULL UNIQUE,
  product_key TEXT NOT NULL UNIQUE,
  search_text TEXT NOT NULL,
  definition TEXT NOT NULL CHECK (json_valid(definition)),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  -- Private, actor-scoped creation receipt. Edits never replace these hashes.
  -- The built-in USDA records have no corresponding user request.
  creation_key TEXT UNIQUE,
  creation_hash TEXT,
  CHECK ((creation_key IS NULL) = (creation_hash IS NULL))
);

-- USDA FoodData Central, SR Legacy, per 100 g edible portion. Added sugars
-- were not supplied. USDA lists trans fat and caffeine as assumed zeros.
INSERT INTO household_foods (id, product_key, search_text, definition) VALUES
  ('8a07c289-3122-462e-bcf4-a729522151ba', '["blueberries, raw",""]', 'blueberries, raw blueberry fresh blueberries',
   '{"name":"Blueberries, raw","brand":null,"aliases":["blueberry","fresh blueberries"],"serving":{"amount":100,"unit":"g","grams":100},"nutrients":{"calories":57,"protein_g":0.74,"carbs_g":14.49,"fat_g":0.33,"fiber_g":2.4,"sugar_g":9.96,"added_sugar_g":null,"saturated_fat_g":0.028,"trans_fat_g":0,"sodium_mg":1,"caffeine_mg":0},"source":{"kind":"database","reference":"USDA FoodData Central SR Legacy 171711 (assumed zero for trans fat and caffeine)","url":"https://fdc.nal.usda.gov/food-details/171711/nutrients"}}'),
  ('f190fa16-82fb-469b-b58a-bdcbb8b5e9c8', '["strawberries, raw",""]', 'strawberries, raw strawberry fresh strawberries',
   '{"name":"Strawberries, raw","brand":null,"aliases":["strawberry","fresh strawberries"],"serving":{"amount":100,"unit":"g","grams":100},"nutrients":{"calories":32,"protein_g":0.67,"carbs_g":7.68,"fat_g":0.3,"fiber_g":2,"sugar_g":4.89,"added_sugar_g":null,"saturated_fat_g":0.015,"trans_fat_g":0,"sodium_mg":1,"caffeine_mg":0},"source":{"kind":"database","reference":"USDA FoodData Central SR Legacy 167762 (assumed zero for trans fat and caffeine)","url":"https://fdc.nal.usda.gov/food-details/167762/nutrients"}}');
